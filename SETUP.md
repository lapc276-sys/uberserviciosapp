# 🚀 Guía de puesta en marcha — Klaudy

Esta guía te lleva de cero a un negocio **en vivo y cobrando**, paso a paso.
Cada pieza se activa sola al pegar su variable de entorno — no hay que tocar código.

Desde diciembre de 2026 la app se publica en **Vercel**: los pasos están al
final ([Publicar en Vercel](#publicar-en-vercel)). Los de Replit siguen aquí
por si hiciera falta volver; ninguna de las dos necesita cambiar código.

> **Regla de oro:** haz los pasos en orden. Los pasos 1–4 son el mínimo para operar y cobrar.
> Para que la **cotización por cámara** mire de verdad las fotos hace falta
> también el **Paso 9 (OpenAI)**: sin esa clave el precio es una demostración
> que no mira las fotos. Todo lo demás se puede sumar después sin prisa.

---

## Paso 1 — Replit (hosting) · ~10 min

### 1a. Traer el proyecto

1. En Replit: **Create Repl → Import from GitHub** →
   `lapc276-sys/uberserviciosapp`, rama `main`.
   - Crea un Repl **nuevo** para esto. No reutilices uno que ya tengas para
     otra cosa (KitchInspect, el de F1…): cada proyecto pisaría al otro.
   - Si el trabajo más reciente todavía está en otra rama (las que empiezan por
     `claude/`) y aún no se ha unido a `main`, elige esa rama hasta que se una.
2. Replit detecta Node.js y lee el archivo `.replit` que ya está en el
   repositorio. No hay que configurar nada más.

### 1b. Secrets: dónde van todas las claves

Panel izquierdo → **Secrets** (el icono del candado). **Cada vez que esta guía
diga "añade la variable X", es aquí.** Mínimo para poder entrar al panel:

| Clave | Valor |
|---|---|
| `AUTH_SECRET` | una cadena larga y aleatoria (ver Paso 3) |
| `ADMIN_EMAIL` | tu correo |
| `ADMIN_PASSWORD` | una contraseña larga |
| `NEXT_PUBLIC_SITE_URL` | la dirección pública, sin barra final |

`NEXT_PUBLIC_SITE_URL` la sabrás después de publicar. Ponla, vuelve a
publicar, y ya queda bien.

⚠️ **`NEXT_PUBLIC_` significa "esto se envía al navegador".** Va solo en la
dirección web, que es pública de todas formas. Nunca se lo pongas a
`AUTH_SECRET` ni a `ADMIN_PASSWORD` — cualquiera que abra tu web podría leerlas.

⚠️ **Un secreto nuevo no entra solo en la web publicada.** Después de añadir o
cambiar uno, **vuelve a publicar** (Deploy → *Redeploy*). Si un paso "no hace
nada", casi siempre es esto.

### 1c. Publicar

Botón **Deploy** → **Autoscale**. Los comandos ya vienen puestos en `.replit`:

- Build: `npm run build`
- Run: `npm run start`

El `start` escucha en `0.0.0.0` y en el puerto que Replit asigne. Comprobado
arrancando en un puerto distinto del habitual.

En unos minutos tendrás una dirección tipo `https://<nombre>.replit.app`.
**Guárdala**: es tu `NEXT_PUBLIC_SITE_URL` hasta que tengas dominio propio.

**Aviso de costes:** un Autoscale Deployment consume créditos de cómputo aparte
de tu suscripción. Con poco tráfico suele ser insignificante, pero míralo antes
de dejarlo corriendo — no vale la pena huir de una factura para encontrarse otra.

✅ **Resultado:** el sitio completo en vivo (páginas, SEO, cotizador, reservas en memoria, chatbot con reglas).

---

## Paso 2 — Base de datos · Gratis · ~10 min

**Sin este paso la app funciona pero no guarda nada.** `lib/db.ts` decide en una
línea: si no existe `DATABASE_URL`, todo va a memoria.

En Replit eso es peor de lo que suena. El despliegue es *autoscale*, o sea que
Replit levanta y apaga varios contenedores según la demanda. Con datos en
memoria **cada contenedor tiene los suyos**: dos clientes cotizando a la vez
pueden caer en contenedores distintos y ver cosas diferentes, y todo se borra
cuando el contenedor duerme. No es "se reinicia": es que no hay una sola verdad.

Por eso mismo el registro público de empresas (`/empezar`) **se niega** a
funcionar sin base de datos: dos empresas podrían quedarse con el mismo enlace.

### Opción A — Postgres de Replit (lo más simple)

1. En tu Repl, barra lateral → **Database** (o *Tools → Database*) → **Create a
   database** → PostgreSQL.
2. Replit crea la base y **pone `DATABASE_URL` en los Secrets él solo**. No
   copies nada a mano.
3. Comprueba en **Secrets** que `DATABASE_URL` aparece.

### Opción B — Supabase (gratis, funciona en cualquier hosting)

1. [supabase.com](https://supabase.com) → **Start your project** → entra con GitHub.
2. **New project** → nombre `homigo` → **guarda la contraseña** → región *East US*.
3. **Project Settings → Database → Connection string**.
4. Elige la cadena de **Connection pooling** (puerto `6543`), **no** la directa
   (`5432`). Autoscale abre y cierra conexiones constantemente y agota una
   conexión directa; el pooler existe justo para eso.
5. Reemplaza `[YOUR-PASSWORD]` por tu contraseña y **añade al final**:
   ```
   ?pgbouncer=true&connection_limit=1
   ```
   Sin eso Prisma prepara sentencias que el pooler no sabe reutilizar, y verás
   errores intermitentes que parecen aleatorios.
6. En Replit → **Secrets** → nueva:
   - `DATABASE_URL` = esa cadena completa

### Crear las tablas (las dos opciones)

En el **Shell** de Replit, una sola vez:

```bash
npm run db:push    # crea las 21 tablas
npm run db:seed    # admin + datos de ejemplo (opcional)
```

> ⚠️ Usa `npm run db:push`, **nunca** `npx prisma db push`. `npx` se descarga
> Prisma 7 y se lleva por delante `node_modules`; ya pasó una vez.

**Cada vez que traigas código nuevo** que cambie `prisma/schema.prisma`, vuelve
a ejecutar `npm run db:push` antes de publicar. Si no, la web intenta guardar
en columnas que la base todavía no tiene y esa parte falla (por ejemplo, el
cronómetro por persona del 24 nov 2026 añadió tablas nuevas).

Luego **vuelve a publicar**.

✅ **Resultado:** reservas, clientes, inquilinos y —lo que más importa— las
muestras de calibración de cada trabajo se guardan de verdad.

---

## Paso 3 — Acceso al panel admin · Gratis · ~5 min

1. Genera un secreto (en el **Shell** de Replit o cualquier terminal):
   ```bash
   openssl rand -base64 32
   ```
   (o usa un generador de contraseñas largo).
2. En **Replit → Secrets** añade:
   - `AUTH_SECRET` = el secreto generado
   - `ADMIN_EMAIL` = tu email (ej. `lapc9801@gmail.com`)
   - `ADMIN_PASSWORD` = una contraseña fuerte que tú elijas
3. Vuelve a publicar.

✅ **Resultado:** entra a `https://TU-URL/admin/login` con ese email y contraseña. Panel protegido con roles.

### 3b. El informe de cada trabajo (para ti y para quien limpia)

Cada cotización hecha con la cámara tiene un informe. Dice cuántas horas lleva, en qué cuartos está el trabajo, qué está fácil, qué pidió el cliente y qué contó de la casa. No lleva precios.

1. Entra a **Admin → AI Vision → Recent analyses**.
2. En la columna **Informe**, toca **Ver**.
3. Arriba sale **Enlace para el equipo**. Tócalo para copiarlo, o usa **Enviar por WhatsApp** para mandárselo a quien va a hacer el trabajo.
   - Ese enlace abre **solo ese informe**, sin iniciar sesión, durante **30 días**.
   - Lleva el nombre del cliente y quién vive en la casa: mándalo solo a quien va a ir.

⚠️ **Sin base de datos (Paso 2), los informes se borran** cada vez que la app se reinicia o vuelves a publicar, y los enlaces que mandaste dejan de abrir.

⚠️ **Si cambias `AUTH_SECRET`**, todos los enlaces del equipo dejan de funcionar (y todos tienen que volver a iniciar sesión). Es la manera de anularlos todos de golpe.

### 3c. Cotización → resultado: ¿acertó cada precio?

En **Admin → Resultados** sale cada precio que dio la cámara y lo que pasó después. Arriba, tres cifras; debajo, cada cotización.

- **¿Lo aceptaron?** Si el cliente toca el botón para reservar debajo del precio, sale «Quiso agendar». Eso todavía no es un sí: la reserva se cierra en WhatsApp, donde la app no ve. Cuando el cliente te conteste, toca **¿Aceptó? Sí / No** en esa cotización.
- **¿Duró lo cotizado?** Se llena solo cuando el equipo cronometra el trabajo con **Cronometrar** (en la misma tarjeta). Se compara de puerta a puerta con las horas cotizadas, con el mismo margen con que se dio el precio.
- **¿Le gustó?** Al marcar una cotización aceptada aparece **Preguntarle al cliente**: abre WhatsApp con un mensaje y un enlace. El cliente toca *Sí* o *No del todo* y puede escribir una línea. **Su respuesta cuenta antes que la tuya.** El enlace solo sirve para esa cotización, durante **60 días**, y no abre el informe del equipo.

Si te equivocas al marcar, vuelve a tocar: cuenta lo último, y lo anterior queda guardado.

Las cotizaciones de demostración (sin `OPENAI_API_KEY`) salen en la lista pero no cuentan en los porcentajes. Lo que filma el equipo en `/pilot` no sale: no es un precio que viera un cliente.

⚠️ **Después de actualizar, una vez: `npm run db:push`** (Paso 2). Hay una tabla nueva y una columna nueva en las cotizaciones. En Vercel lo hace solo al publicar en producción.

---

## Paso 4 — Stripe (cobrar dinero) · Gratis abrir · ~20 min

1. Entra a **[stripe.com](https://stripe.com)** → **Start now** → crea la cuenta con tu email.
2. Completa el registro del negocio (nombre legal, dirección, cuenta bancaria donde recibirás el dinero). *Puedes empezar en modo test y activar después.*
3. **Developers → API keys** → copia la **Secret key** (`sk_live_…` o `sk_test_…`).
4. **Developers → Webhooks → Add endpoint**:
   - URL: `https://TU-URL/api/stripe/webhook`
   - Eventos: `invoice.paid`, `invoice.payment_succeeded` y
     `checkout.session.completed`. El último guarda la tarjeta de la política
     de cancelación aunque el cliente cierre la pestaña antes de volver.
   - Copia el **Signing secret** (`whsec_…`).
5. En **Replit → Secrets**:
   - `STRIPE_SECRET_KEY` = `sk_…`
   - `STRIPE_WEBHOOK_SECRET` = `whsec_…`
6. Vuelve a publicar.

✅ **Resultado:** cuando marcas un trabajo como **COMPLETED** en `/admin/bookings`, se hace su **factura de Stripe** y se le manda al cliente por correo (paga después del servicio, como dice la web). Al pagarse, sale como pagada en tu panel. Al lado de cada reserva se lee en qué quedó su factura; si algo falló, ahí está el botón **Mandar la factura**.

⚠️ **Con la clave de prueba (`sk_test_…`) Stripe no manda correos**, y el panel te lo dice. Para comprobar que el correo llega hace falta la clave real (`sk_live_…`): haz una reserva a tu nombre, **sin limpiador asignado** (si lo tiene, marcarla como hecha le paga), márcala como **COMPLETED** y luego como **CANCELED**. Al cancelarla, la factura se anula sola.

#### La firma de cancelación (apagada hasta que la lea un abogado)

El formulario puede pedir que el cliente firme la política de cancelación. **Empieza apagada**: mientras lo esté, cancelar no tiene cargo.

1. Dale el texto a un abogado. Es la función `policyText`, en
   `lib/bookings/policy.ts`, en español y en inglés.
2. Cuando te dé el visto bueno, en **Secrets** (en Vercel, **Environment
   Variables**): `CANCELLATION_SIGNATURE` = `on`.
3. Vuelve a publicar.

Desde ese momento:
- al reservar, el cliente firma y guarda una tarjeta en la página de Stripe,
  sin que se le cobre nada;
- si cancela con menos de 24 horas, o quien va a limpiar no puede entrar, se le
  cobra la mitad del precio más bajo de su cotización;
- si no hay tarjeta, o la tarjeta es rechazada, le llega una factura por esa
  misma cantidad.

Sin Stripe, el cargo queda anotado como pendiente en `/admin/bookings` para
cobrarlo a mano. Si alguna vez dice **«en duda»**, no lo cobres todavía: toca
**«Mirar en Stripe»**. Te dice si se cobró o no, lo deja anotado y le escribe al
cliente. No cobra nada.

### 4b. Activar pagos a los pros (Stripe Connect)

Para que la plataforma **le pague a los limpiadores** automáticamente:

1. En Stripe: **Connect → Get started** → elige **Platform or marketplace**.
2. Completa el perfil de la plataforma (nombre, sitio web, descripción del negocio).
3. Activa el tipo de cuenta **Express** — Stripe se encarga de verificar identidad, datos bancarios y de emitir los **1099** de tus pros, que es justo lo que no quieres manejar tú.
4. No hace falta ninguna variable extra: usa la misma `STRIPE_SECRET_KEY`.

Después, cada pro entra a `tudominio.com/pros/payouts` y completa su registro en ~3 minutos. Cuando marcas un trabajo como **COMPLETED**, el pago se transfiere solo.

> Si Connect no está activo, la plataforma sigue funcionando: las ganancias quedan registradas como *pendientes* y el pro ve un aviso claro de que falta configurar sus datos bancarios.

> 💰 Con los pasos 1–4 el negocio ya **recibe reservas y cobra**. Lo que sigue es crecimiento.

---

## Paso 5 — Dominio propio · ~$12/año · ~15 min

1. Compra el dominio en **[namecheap.com](https://namecheap.com)** o **[cloudflare.com](https://cloudflare.com)** (ej. `homigoservices.com`).
2. En Replit → **Deployments** → pestaña **Settings** → **Link a domain** →
   escribe tu dominio. Replit te da los registros DNS (normalmente uno `A` y uno
   `TXT`) para copiar en Namecheap/Cloudflare. Tarda desde minutos hasta unas
   horas en verificarse.
   - Si usas Cloudflare y Replit no consigue verificarlo, cambia esos registros
     a *DNS only* (la nube gris en vez de la naranja) y vuelve a intentarlo.
3. En **Secrets**: `NEXT_PUBLIC_SITE_URL` = `https://tudominio.com` (y
   `CRON_TARGET_URL` igual, si ya hiciste el Paso 11) → vuelve a publicar.

✅ **Resultado:** URL profesional + SEO apuntando al dominio correcto.

---

## Paso 6 — Resend (emails automáticos) · Gratis hasta 3,000/mes · ~15 min

1. Entra a **[resend.com](https://resend.com)** → **Sign up**.
2. **Domains → Add Domain** → tu dominio → añade los registros DNS que te indica (en Namecheap/Cloudflare).
3. **API Keys → Create API Key** → copia la key (`re_…`).
4. En **Replit → Secrets**:
   - `RESEND_API_KEY` = `re_…`
   - `RESEND_FROM` = `Klaudy <hello@tudominio.com>`
5. Vuelve a publicar.

✅ **Resultado:** confirmaciones, recordatorios 24h/2h, solicitudes de reseña y win-back **por email, solos** (los recordatorios necesitan además el Paso 11).

---

## Paso 7 — Twilio (SMS) · ~$1/mes + ~1¢ por SMS · ~20 min

1. Entra a **[twilio.com](https://twilio.com)** → crea cuenta → verifica tu teléfono.
2. **Phone Numbers → Buy a Number** → compra un número de EE. UU. con SMS.
3. En la **Console** copia: `Account SID` y `Auth Token`.
4. En **Replit → Secrets**:
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` (formato `+1XXXXXXXXXX`)
5. Vuelve a publicar.

✅ **Resultado:** SMS de confirmación y recordatorios + notificación al pro asignado.

### 7b. Activar el agente de voz IA

Para que la IA **conteste el teléfono**:

1. En Twilio: **Phone Numbers → Manage → Active numbers** → clic en tu número.
2. En **Voice & Fax → A call comes in**: elige **Webhook**, pega `https://TU-URL/api/voice/incoming`, método **HTTP POST**.
3. En **Call status changes**: pega `https://TU-URL/api/voice/status`, método **HTTP POST**.
4. **Save.**

Opcional en **Replit → Secrets**:
- `VOICE_TRANSFER_NUMBER` = tu celular, para cuando el cliente pida hablar con una persona.
- `TWILIO_VOICE` = otra voz de la lista de Twilio (por defecto `Polly.Joanna-Neural`).

✅ **Resultado:** llama a tu número y la IA contesta, califica, cotiza con tus precios reales y te manda por SMS el link para reservar.

> ⚠️ Para volumen en EE. UU. te pedirán registro **A2P 10DLC** (Twilio te guía; tarda unos días). Empieza igual — los primeros SMS salen.

---

## Paso 8 — WhatsApp Business (Meta) · Gratis abrir · ~45 min

1. Entra a **[business.facebook.com](https://business.facebook.com)** → crea tu **portafolio de negocio**.
2. Ve a **[developers.facebook.com](https://developers.facebook.com)** → **My Apps → Create App** → tipo **Business**.
3. En la app: **Add Product → WhatsApp → Set up**. Meta te da un **número de prueba** gratis para empezar.
4. En **WhatsApp → API Setup** copia:
   - **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`
   - **Access token** (crea uno permanente en *Business Settings → System Users*) → `WHATSAPP_ACCESS_TOKEN`
5. Inventa un texto secreto (ej. `homigo-verify-2026`) → `WHATSAPP_VERIFY_TOKEN`.
6. En **App Settings → Basic** copia el **App Secret** → `WHATSAPP_APP_SECRET`.
7. Pega esas 4 variables en **Replit → Secrets** → vuelve a publicar.
8. De vuelta en Meta: **WhatsApp → Configuration → Webhook → Edit**:
   - Callback URL: `https://TU-URL/api/whatsapp`
   - Verify token: el mismo que inventaste
   - **Verify and save** → suscríbete al campo **messages**.

✅ **Resultado:** tu agente IA contesta WhatsApp con tus precios reales y guarda cada chat como lead.

---

## Paso 9 — OpenAI (la IA que mira las fotos y conversa) · centavos por uso · ~5 min

1. Entra a **[platform.openai.com](https://platform.openai.com)** → crea cuenta → **Billing** → añade $5–10 de crédito.
2. **API Keys → Create new secret key** → copia (`sk-…`).
3. En **Replit → Secrets**: `OPENAI_API_KEY` = `sk-…` → vuelve a publicar.
4. **No hace falta elegir modelo.** La app usa `gpt-6.1-terra` para mirar las
   fotos y para el chat. Si en Secrets (o en Vercel → *Settings → Environment
   Variables*) tienes `OPENAI_VISION_MODEL`, `OPENAI_SCOUT_MODEL` u
   `OPENAI_MODEL` con un nombre que empieza por `gpt-4o`, **bórralo** y vuelve
   a publicar: OpenAI apaga esos modelos el **14 de enero de 2027**. Si se te
   olvida no se rompe nada, porque ese día empieza a contestar
   `gpt-6.1-terra`; **/admin/vision** te lo avisa mientras tanto.
5. **Los precios de la cámara suben con el modelo nuevo**: con las mismas
   fotos da entre un 25 y un 40 % más de minutos que `gpt-4o`. La mitad son
   cosas que el otro no nombraba, y la otra mitad, que es más severo con la
   suciedad, también con lo que ya está limpio. No compares una cotización de
   antes con una de ahora. En **/admin/vision → «Qué modelo respondió»** se ve
   cuál hizo cada una.
6. **Antes de probar otro modelo** (por ejemplo `gpt-6.3-astra`), en la Shell:
   `npx tsx scripts/vision-check.ts gpt-6.3-astra`. Dice si ese modelo acepta
   las peticiones de la app. Si dice que no, **no lo pongas**: ningún cliente
   recibiría precio. Si dice que sí, compara con fotos cuánto cambian los
   minutos y por qué:
   ```bash
   npx tsx scripts/vision-retest.ts --dir <carpeta con fotos> --edge 512 --conditions base --against gpt-6.3-astra --runs 3
   ```
   `OPENAI_SCOUT_MODEL` cambia solo la mirada rápida de cada cuarto (las
   etiquetas de «Lo que vi», los primeros planos y las preguntas), sin tocar
   los minutos.

✅ **Resultado:**
- La **cotización por cámara** pasa de demostración a inspección real: la IA
  puntúa la suciedad de cada cuarto, ve los objetos y lo que está roto, y el
  código calcula el precio con eso. Sin la clave, el recorrido funciona igual
  pero el precio sale de una plantilla que no mira las fotos (el análisis lleva
  la advertencia *"Demo estimate"*).
- El chatbot y WhatsApp pasan de "reglas" a conversación natural completa.
- El **recorrido conversa en vivo** (ver abajo).

> 🔒 Esta clave va **solo** en Secrets. No la pegues en un chat, en un correo
> ni en una captura: quien la tenga gasta tu crédito.

### 9b. La conversación en vivo del recorrido

Con la clave puesta, el recorrido de la cámara (portada y `/quote/video`)
ofrece **«Conversar en vivo con el asistente»**, marcado por defecto. Es como
una llamada: el cliente habla normal ("ya estoy en la puerta", "aquí no hay
horno", "sí, el horno también") y el asistente contesta al momento, se deja
interrumpir y ve lo que enseña la cámara ("acércate un poco").

- **Cuesta por minuto hablado**: unos 30 ¢ a $1 por recorrido. Para que nadie
  te vacíe el crédito: 6 recorridos por hora por conexión y 200 al día. Cada
  conversación se corta sola a los 25 minutos y sigue con la voz normal.
- **El precio no lo pone el asistente.** No lo sabe ni lo puede decir; sale
  del código, como siempre. Un "sí" que suma minutos solo cuenta si el cliente
  lo dijo claro.
- **Si falla** (sin señal, navegador viejo, OpenAI caído), el recorrido sigue
  solo con la voz del teléfono, como antes. El cliente ve "Se cortó la
  conversación en vivo".
- **Para apagarlo**: en Secrets, `LIVE_VOICE` = `off` → vuelve a publicar.
- **Para cambiar el tope diario**: `LIVE_DAILY_LIMIT` = el número que quieras.

Opcionales (no hace falta tocarlos):

| Secret | Para qué |
|---|---|
| `OPENAI_REALTIME_MODEL` | El modelo de voz. Por defecto prueba `gpt-realtime-2.1` y, si tu cuenta no lo tiene, `gpt-realtime` (que OpenAI retira el 20 ene 2027). |
| `OPENAI_REALTIME_VOICE` | La voz. Por defecto `marin`. |
| `OPENAI_REALTIME_TRANSCRIBE_MODEL` | Lo que escribe lo que dijo el cliente, para comprobar los "sí". Por defecto `gpt-4o-mini-transcribe`, que **OpenAI apaga el 26 feb 2027**: antes de esa fecha pon aquí su reemplazo (por ejemplo `gpt-transcribe`). Si no, los "sí" que suman minutos se piden tocando la pantalla. |

**¿Tu clave y tu saldo sirven para esto?** En el Shell de Replit:

```
npx tsx scripts/live-check.ts
```

Responde «OK: OpenAI acepta la conversación en vivo…» o por qué no: 401 es
una clave mala y 429 es que no queda saldo. No gasta nada: no abre ninguna
conversación.

**Pruébalo tú primero**, con el teléfono, en tu cocina, antes de mandárselo a
un cliente. Ábrelo en Chrome (o Safari en iPhone), no dentro de la app de
Replit: ahí el micrófono a menudo no funciona. Que OpenAI acepta la
configuración ya está comprobado (1 dic 2026). La conversación de voz de
verdad solo se puede probar con un teléfono.

---

## Paso 10 — Marketing y medición · Gratis · ~30 min

**Google Business Profile** (clave para SEO local):
1. **[business.google.com](https://business.google.com)** → crea el perfil con el nombre, teléfono y área de servicio.
2. Verifica el negocio (Google te envía código).
3. Pon la URL de tu sitio → empiezan a llegar clientes de Google Maps.

**Google Analytics 4:**
1. **[analytics.google.com](https://analytics.google.com)** → crea propiedad → copia el ID `G-XXXXXXX`.
2. En **Replit → Secrets**: `NEXT_PUBLIC_GA_ID` = `G-XXXXXXX`.

**Messenger + Instagram DM automáticos** (opcional):
1. En la misma app de Meta que creaste para WhatsApp: **Add Product → Messenger → Settings**.
2. Conecta tu página de Facebook y genera un **Page Access Token** → `META_PAGE_TOKEN`.
3. Inventa un texto secreto → `META_VERIFY_TOKEN`. Copia el **App Secret** → `META_APP_SECRET`.
4. En **Webhooks**: URL `https://TU-URL/api/meta/messenger`, pega el verify token, suscríbete a **messages**.
5. Para Instagram: conecta tu cuenta profesional de IG a la página y repite la suscripción.

**Etiquetar tus anuncios** (importante para saber qué funciona):
Cuando pongas anuncios, agrega parámetros UTM al link de destino. Ejemplo:
`https://tudominio.com/?utm_source=google&utm_medium=cpc&utm_campaign=nyc-deep-clean`
El panel **Marketing** te dirá cuántas reservas y cuánto dinero trajo cada canal, y el **CAC máximo** que puedes pagar por reserva.

**Meta Pixel** (para anuncios de Facebook/Instagram después):
1. **Events Manager** en business.facebook.com → crea Pixel → copia el ID numérico.
2. En **Replit → Secrets**: `NEXT_PUBLIC_META_PIXEL_ID` = ese ID.

---

## Paso 11 — Tareas programadas (recordatorios y campañas) · ~10 min

Los recordatorios de 24 h / 2 h, las solicitudes de reseña y las campañas no
los dispara nadie: los lanza un reloj. En Replit ese reloj se crea a mano, una
vez: **Deployments → Scheduled**, una tarea por cada fila.

| Tarea | Comando | Cuándo |
|---|---|---|
| Recordatorios | `npm run cron:reminders` | cada hora: `0 * * * *` |
| Campañas | `npm run cron:campaigns` | martes 15:00 UTC: `0 15 * * 2` (si Replit pide zona horaria, elige UTC) |

Necesitan dos secretos más:

| Clave | Valor |
|---|---|
| `CRON_SECRET` | otra cadena aleatoria (`openssl rand -base64 32`) |
| `CRON_TARGET_URL` | la misma dirección pública de la app |

Hace falta `CRON_TARGET_URL` porque una tarea programada corre en un contenedor
**distinto** al de la web: no puede llamarse a sí misma por `localhost`. Cuando
cambies a dominio propio (Paso 5), cámbiala también.

Si una tarea falla —clave incorrecta, web caída— el comando **termina con
error**, así que Replit te la marca en rojo. Una tarea rota que apareciera en
verde sería peor que no tener tarea: creerías que se enviaron recordatorios que
nadie recibió.

✅ **Resultado:** los recordatorios salen solos cada hora (cada uno una sola
vez por reserva) y las campañas cada martes.

---

## Paso 12 — Guardar los videos del equipo (Cloudflare R2) · 10 GB gratis · ~15 min

Solo hace falta si el equipo graba con **manos libres** en `/pilot/tiempo`.
Sin este paso todo funciona igual: los tiempos se guardan, y el video se queda
en el teléfono con un botón para guardarlo al terminar (un archivo .zip que
luego se puede subir con el Paso 13).

Una hora de trabajo grabada pesa hasta unos 350 MB. El teléfono la sube
directamente a R2 en partes de 30 segundos que se reproducen solas; no pasa
por Replit. Cómo se guarda todo y por qué: `docs/DATOS.md`.

1. **[dash.cloudflare.com](https://dash.cloudflare.com)** → **R2** → **Create bucket** → nombre `klaudy-trabajos`.
2. En el bucket → **Settings** → **CORS policy** → **Edit**, y pega esto (cambia la dirección por la tuya):
   ```json
   [
     {
       "AllowedOrigins": ["https://tudominio.com"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["Content-Type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
   Sin esto el navegador del teléfono no deja subir nada, y los videos se
   quedan en el teléfono.
3. **R2** → **Manage R2 API Tokens** → **Create API token** → permiso
   **Object Read & Write**, solo para ese bucket. Te enseña un **Access Key
   ID** y un **Secret Access Key** una sola vez.
4. En **Replit → Secrets**:
   - `STORAGE_S3_ENDPOINT` = `https://<TU-ACCOUNT-ID>.r2.cloudflarestorage.com` (aparece en la página de R2)
   - `STORAGE_S3_BUCKET` = `klaudy-trabajos`
   - `STORAGE_S3_ACCESS_KEY_ID` = el Access Key ID
   - `STORAGE_S3_SECRET_ACCESS_KEY` = el Secret Access Key
5. Vuelve a publicar.

✅ **Resultado:** en el cronómetro, con manos libres, pone "N partes subidas".

> 💸 R2 da 10 GB gratis al mes y luego cobra por GB guardado, sin cobrar por
> descargar (a noviembre de 2026; compruébalo en su página de precios). Sirve
> también AWS S3: mismas variables, con su dirección.

---

## Paso 13 — Procesar los videos (pipeline de datos) · Gratis · ~20 min

Solo hace falta cuando ya hay videos (Paso 12). Revisa cada grabación (que
no falte ninguna parte y que los bytes sean los que grabó el teléfono), saca
fotogramas con su hora exacta, resume el movimiento, y prepara los datasets
para entrenar. Es Python, vive en la carpeta `pipeline/` y usa la misma base
de datos y el mismo bucket que la app: **no hay Secrets nuevos**.

1. En Replit, en la pestaña **Shell**:
   ```bash
   pip install -r pipeline/requirements.txt
   ```
   Y en **Tools → Dependencies → System**, añade el paquete `ffmpeg`.
2. Compruébalo: procesa lo que esté pendiente y termina.
   ```bash
   cd pipeline && python -m klaudy_pipeline run --once
   ```
   Escribe una línea por trabajo hecho (`"ok": true`).
3. **Deployments → Scheduled**, dos tareas:
   - cada 5 minutos: `cd pipeline && python -m klaudy_pipeline run --once`
   - cada hora: `cd pipeline && python -m klaudy_pipeline sweep`
4. Cuando quieras un dataset:
   ```bash
   cd pipeline && python -m klaudy_pipeline export trabajos --description "primer corte"
   ```
   Queda en el bucket, en `datasets/trabajos/v1/`, y la próxima vez será `v2`.

Otras órdenes, para cuando hagan falta:

- `ingest-zip archivo.zip` — sube un video que se quedó en el teléfono.
- `delete-recording <id> --reason "lo pidió"` — borra una grabación entera.
- `withdraw-consent <workerId>` — saca a una persona de los datasets siguientes.
- `purge --older-than-days 365` — dice qué borraría por antigüedad; con
  `--apply` lo borra. Nada se borra solo.

✅ **Resultado:** después de un trabajo con manos libres, a los ~10 minutos
la grabación tiene sus fotogramas y su revisión hechas.

---

## Paso 14 — Comprobar que la IA mide (antes de enseñar cifras) · ~30 min + anotar

Sirve para saber si los números de la IA son una **medición** o solo una
demostración. Son cuatro cosas, y ninguna necesita Secrets nuevos.

1. **Base de datos al día.** Hay columnas nuevas (cómo se calificó cada
   muestra del piloto). En la pestaña **Shell**: `npm run db:push`.
2. **Cada precio guarda con qué se hizo.** No hay que hacer nada: el modelo
   que contestó, la versión del prompt, los ajustes y las tablas de tiempo se
   guardan solos con cada análisis. Lo ves en **/admin/vision**.
3. **Piloto a ciegas.** En **/pilot**, el limpiador califica cada cuarto del 1
   al 5 **antes** de ver lo que dijo la IA, y después la comparación. Lo que
   marcó a ciegas es la etiqueta y ya no se cambia. Tampoco se enseña la
   predicción de tiempo antes de escribir lo que tardó de verdad.
4. **¿Da la IA la misma respuesta dos veces?** Para guardar las fotos que vio
   la IA, en Secrets: `VISION_ARCHIVE_MODE` = `full`. Solo se guardan con la
   casilla de consentimiento del cliente marcada en el piloto. Después de un
   recorrido de piloto, en **Shell**:
   ```bash
   npx tsx scripts/vision-retest.ts --analysis <id del análisis> --runs 5
   ```
   Manda las mismas fotos 5 veces, con detalle alto y más pequeñas (unas 20
   llamadas, centavos), y dice en español si la respuesta es estable y si la
   resolución importa. `--dry-run` dice lo que haría sin gastar nada.
5. **El set de oro (la prueba de la estufa).** Personas anotan videos reales
   y el pipeline compara: la guía completa está en `docs/ANOTACION.md`.
   ```bash
   cd pipeline
   python -m klaudy_pipeline annotation-video <grabación> --from 10:00 --to 25:00 --out estufa.mp4
   python -m klaudy_pipeline import-annotations hoja-ana.csv --annotator ana
   python -m klaudy_pipeline evaluate
   ```

✅ **Resultado:** una frase por cosa medida, del tipo «el sistema encontró el
95% de las tareas; el 82% con inicio y fin a ±2 s», y la lista de lo que
todavía no mide. Esa frase es la que se enseña a un inversor o a un CTO, no la
demostración.

---

## ✅ Checklist final

| Paso | Cuenta | Variable(s) | ¿Listo? |
|------|--------|-------------|---------|
| 1 | Replit (hosting) | — | ☐ |
| 2 | Base de datos (Postgres de Replit o Supabase) | `DATABASE_URL` | ☐ |
| 3 | Admin | `AUTH_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | ☐ |
| 4 | Stripe | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | ☐ |
| 4 | Firma de cancelación, **después** de que la lea un abogado | `CANCELLATION_SIGNATURE` = `on` | ☐ |
| 5 | Cómo te contactan los clientes | `NEXT_PUBLIC_WHATSAPP`, `NEXT_PUBLIC_CONTACT_PHONE`, `NEXT_PUBLIC_CONTACT_EMAIL` | ☐ |
| 5 | Dominio | `NEXT_PUBLIC_SITE_URL` | ☐ |
| 6 | Resend | `RESEND_API_KEY`, `RESEND_FROM` | ☐ |
| 7 | Twilio | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | ☐ |
| 8 | WhatsApp | `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` | ☐ |
| 9 | OpenAI | `OPENAI_API_KEY` | ☐ |
| 10 | GA4 / Pixel | `NEXT_PUBLIC_GA_ID`, `NEXT_PUBLIC_META_PIXEL_ID` | ☐ |
| 10b | Messenger / Instagram | `META_VERIFY_TOKEN`, `META_PAGE_TOKEN`, `META_APP_SECRET` | ☐ |
| 11 | Tareas programadas | `CRON_SECRET`, `CRON_TARGET_URL` | ☐ |
| 12 | Videos del equipo (R2) | `STORAGE_S3_ENDPOINT`, `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY_ID`, `STORAGE_S3_SECRET_ACCESS_KEY` | ☐ |
| 13 | Pipeline de datos | — (usa las del 2 y el 12) | ☐ |

Todas van en **Replit → Secrets**, y después de cada tanda: **volver a publicar**.

**¿Dudas al hacer un paso?** Pídeme ayuda con el paso exacto y te guío en detalle.

---

## Vender el motor a otras empresas de limpieza

Esta parte no necesita ninguna cuenta ni ninguna clave. Funciona ya.

La idea: en vez de conseguir clientes uno a uno, le cobras a una empresa de
limpieza que ya tiene clientes por usar tu motor de cotización. Ellos no
compran limpiezas, compran dejar de perder dos horas conduciendo para cotizar
un trabajo de 200 dólares.

### Cómo dar de alta a una empresa

1. Entra a **`/admin/tenants`** (menú lateral → **Licensing**).
2. **New account** → rellena:
   - **Company name** y **contact email**
   - **Plan** — empieza siempre en `trial` (50 cotizaciones al mes, gratis)
   - **Currency** — la moneda de ellos: `USD`, `EUR`, `MXN`, `GBP`…
   - **Charged per labor hour** — lo que ELLOS le cobran a su cliente por hora
   - **Their cost per labor hour** — lo que ELLOS le pagan a su limpiador
   - **Tax rate (%)** — su impuesto (IVA 16% en México, VAT 20% en UK…)
   - **Supply cost multiplier** — `1.0` son precios de mayorista de EE.UU.
     Súbelo en países caros, bájalo en países baratos.
3. **Create and issue key.**

### ⚠️ La clave se muestra UNA sola vez

Sale en un recuadro amarillo. Cópiala y mándasela por un canal seguro en ese
momento. Nosotros guardamos un hash, no la clave — si se pierde, no se
recupera, se emite otra. Esto es a propósito: si nosotros pudiéramos leerla,
cualquiera que entrara a la base de datos también podría.

### Qué hacen ellos con la clave

Su programador manda esto desde **su servidor** (nunca desde el navegador — una
clave en JavaScript es una clave publicada):

```
POST https://tu-dominio.com/api/v1/quote
Authorization: Bearer hk_live_...
```

La documentación completa para entregarles está en **`docs/API.md`**.

### Por qué el motor mejora con el uso (y por qué eso los ata)

Cada empresa tiene su propio modelo de tiempo. Al principio usan nuestras
constantes de fábrica. A medida que acumulan trabajos terminados — minutos
predichos contra minutos reales — se ajusta a SUS cuadrillas.

Ese ajuste se guarda en su cuenta. Las mismas imágenes le dan a una empresa
150 minutos y a otra 120, porque sus equipos realmente tardan distinto.

**Esto es lo que hace que no se vayan a la competencia**: llevarse la
suscripción es fácil, llevarse cuarenta trabajos de calibración no. Cuanto más
tiempo usan el motor, más caro les sale cambiarlo — y más barato te sale a ti
mantenerlos.

### Ver cómo les va

En `/admin/tenants` ves por empresa: plan, últimos 4 de su clave, su tarifa,
cotizaciones del mes contra su límite, valor total cotizado y sobre cuántos
trabajos está calibrado su modelo.

El **valor cotizado** es tu mejor argumento de venta en la renovación: no les
dices "pagas 200 al mes", les dices "cotizaste 40.000 con esto".

---

## Bot de tiempos por voz (Telegram) — solo para ti y tu equipo

Esto **no es para clientes.** Es para que tú, con guantes puestos y las manos
ocupadas, registres cuánto tarda cada habitación de verdad.

Por qué importa: hoy un trabajo te da *un* número — "tardé 3 horas". Eso
demuestra que la estimación falló pero no dice **dónde**. Con esto, cada
habitación es una muestra etiquetada. Un trabajo pasa de valer 1 dato a valer
4 o 5.

### Crear el bot (5 minutos)

1. Abre Telegram y busca **@BotFather** (el oficial, con marca azul).
2. Escríbele **`/newbot`**.
3. Te pide un nombre — pon el que quieras, por ejemplo `Tiempos Klaudy`.
4. Te pide un usuario — tiene que terminar en `bot`, por ejemplo
   `homigo_tiempos_bot`.
5. Te devuelve un **token** con este aspecto:
   `8123456789:AAH8x-...`

⚠️ **Ese token es la llave del bot.** Cualquiera que lo tenga puede controlarlo.
No lo pegues en un chat ni en una captura.

### Conectarlo (en Replit → Secrets)

| Variable | Valor |
|---|---|
| `TELEGRAM_BOT_TOKEN` | el token de BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | invéntate una contraseña larga, la que sea |
| `TELEGRAM_ALLOWED_CHATS` | (lo rellenas en el paso siguiente) |

Vuelve a publicar para que las variables entren.

### Averiguar tu chat id

Escríbele **cualquier cosa a tu bot** desde Telegram. Te va a contestar:

> Este bot es privado. Chat id: `123456789`

Copia ese número, ponlo en **`TELEGRAM_ALLOWED_CHATS`** y vuelve a publicar.
Si luego entra alguien más en tu equipo, se añade separado por comas:
`123456789,987654321`.

**Ese es el control de acceso.** El nombre de un bot lo puede encontrar
cualquiera; sin esta lista, un desconocido podría meter datos falsos justo en
el conjunto que estás construyendo. Si la lista está vacía, el bot no acepta a
nadie — a propósito.

### Activar el webhook

Una sola vez, desde el navegador. Cambia las tres partes en mayúsculas:

```
https://api.telegram.org/botTU_TOKEN/setWebhook?url=https://TU_DOMINIO/api/telegram/webhook&secret_token=TU_SECRETO
```

Si responde `{"ok":true,...}`, ya está.

### Cómo se usa en el trabajo

| Dices | Pasa |
|---|---|
| "nuevo trabajo Roma Norte" | abre el trabajo |
| "cocina" | empieza a contar la cocina |
| "cocina el horno" | igual, guardando el detalle |
| "baño" | **cierra la cocina** y empieza el baño |
| "termino" | cierra la habitación actual |
| "estado" | qué hay abierto ahora |
| "fin del trabajo" | cierra todo y te manda el resumen |
| "cancelar" | descarta lo abierto (por si te equivocaste) |

**No tienes que cerrar una habitación antes de abrir otra.** Al decir el
nombre de la siguiente, la anterior se cierra sola — porque en la vida real
uno camina de la cocina al baño y dice "baño", no se para a cerrar nada.

**Notas de voz:** funcionan si tienes `OPENAI_API_KEY` puesta. Sin ella el bot
sigue funcionando con texto escrito.

### Dónde ves el resultado

En **`/admin/timings`**. Ahí sale, por tipo de habitación, los minutos reales
medidos contra lo que el estimador está suponiendo, y la diferencia entre
ambos.

Una diferencia **positiva** significa que estás cotizando esa habitación por
debajo — el trabajo se alarga y lo paga tu margen. Es el error caro.

Debajo de 8 muestras aparece "too few": con tan pocos datos una jornada rara
mueve la mediana entera. No cambies precios con eso.

---

## Publicar en Vercel

Desde diciembre de 2026 la app se publica en Vercel. Es la empresa que hace
Next.js (el sistema de la app), es más rápida que Replit, y **cada cambio
tiene su propia dirección de prueba**.

Tu cuenta ya existe y el repositorio ya está conectado. Hasta ahora, cada
publicación falló en un segundo, antes de construir nada. Esto es lo que
falta, en orden. Son unos 30 minutos.

### 1. Plan Pro ($20 al mes): imprescindible

En Vercel, arriba a la izquierda elige tu equipo → **Settings → Billing →
Upgrade to Pro**.

- Los recordatorios de las citas corren **cada hora** (`vercel.json`). El plan
  gratis (Hobby) solo permite tareas una vez al día, y **rechaza la
  publicación entera** si ve una más frecuente.
- El plan gratis tampoco permite uso comercial.
- **No pongas los recordatorios una vez al día para ahorrarte el plan.** El
  aviso de "tu limpieza es en 2 horas" tiene una ventana de ±1 hora: una vez
  al día, casi nunca llegaría.

### 2. Un solo proyecto

El repositorio está conectado a **dos** proyectos, `uberserviciosapp` y
`visionhome`, y cada cambio se publica dos veces. Quédate con
**`uberserviciosapp`** y borra el otro: entra a `visionhome` → **Settings** →
al final, **Delete Project**.

### 3. La base de datos (Neon, gratis)

1. Proyecto `uberserviciosapp` → pestaña **Storage** → **Create Database** →
   **Neon** → plan **Free**.
2. Región: **Washington, D.C. (US East)**, la misma donde corre la app.
3. Conéctala al proyecto en los tres entornos (Production, Preview,
   Development). Eso crea solas `DATABASE_URL` y `DATABASE_URL_UNPOOLED`.
   **No las toques.**
4. **Las tablas se crean solas** en la siguiente publicación a producción
   (`scripts/vercel-build.mjs`). En Vercel ya no hace falta `npm run db:push`.
5. Si usas otra base de datos (Supabase, por ejemplo), pon `DATABASE_URL` con
   la dirección del pooler **y** `DATABASE_URL_UNPOOLED` con la directa. Sin la
   directa, la publicación se para y te dice que falta: por el pooler no se
   pueden cambiar las tablas.

⚠️ Sin base de datos, en Vercel no se guarda nada: la app vive repartida en
varias copias que aparecen y desaparecen, y lo que guarda en memoria se pierde.

### 4. Las claves (las mismas de Replit)

Proyecto → **Settings → Environment Variables**. Cópialas de Replit →
**Secrets**, una por una, y marca **Production** y **Preview** en cada una.

| Clave | Para qué |
|---|---|
| `AUTH_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Entrar al panel (Paso 3). Si cambias `AUTH_SECRET`, los enlaces del equipo dejan de abrir |
| `OPENAI_API_KEY` | Que la cámara mire de verdad (Paso 9) |
| `CRON_SECRET` | **Obligatoria.** Sin ella, los recordatorios y las campañas **no corren** en producción, a propósito: sin clave, cualquiera podría lanzar una campaña a tus clientes. Una cadena aleatoria larga |
| `NEXT_PUBLIC_SITE_URL` | `https://uberserviciosapp.vercel.app` hasta que tengas dominio |
| `NEXT_PUBLIC_WHATSAPP`, `NEXT_PUBLIC_CONTACT_PHONE`, `NEXT_PUBLIC_CONTACT_EMAIL` | Cómo te contactan. El WhatsApp, solo números y con el 1 delante (`13475551234`). Lo que dejes vacío no sale en la web |
| El resto (Stripe, Resend, Twilio, WhatsApp, Meta, `STORAGE_S3_*`, Telegram) | Igual que en Replit, cuando los uses |

- Las que empiezan por `NEXT_PUBLIC_` se graban al publicar: si cambias una,
  vuelve a publicar.
- Las claves se pegan **solo** en Vercel. Nunca por chat.

### 5. Publicar

**Deployments** → la de arriba → **⋯ → Redeploy**. En unos 3 minutos la app
está en `https://uberserviciosapp.vercel.app`. Prueba la portada, la cámara y
`/admin/login`.

Si sale en rojo, abre esa publicación: el motivo está escrito arriba.
Mándamelo tal cual.

### Cómo se trabaja desde ahora

- **Cada cambio en `main` se publica solo.** No hay líneas para pegar en una
  Shell.
- **Cada rama tiene su dirección de prueba** (*Preview*). Ahí se prueba un
  cambio antes de pasarlo a main.
  - Vercel pide iniciar sesión para verla. Ábrela en el teléfono con tu
    cuenta.
  - Las pruebas usan la misma base de datos que la app de verdad, pero nunca
    cambian sus tablas: eso solo lo hace una publicación a producción.
- **Los enlaces del equipo (informes) mándalos desde la dirección de
  producción**, no desde una de prueba, que pide iniciar sesión en Vercel.

### El dominio, cuando decidas el nombre

1. Cómpralo en **Cloudflare**: precio de coste y sin recargo al renovar.
2. En Vercel → **Settings → Domains → Add**. Vercel te dice los registros DNS
   que hay que poner en Cloudflare. Pónlos en modo **DNS only** (la nube gris).
3. Cambia `NEXT_PUBLIC_SITE_URL` al dominio nuevo y vuelve a publicar.

### Qué cambia respecto a esta guía

| En Replit | En Vercel |
|---|---|
| **Secrets** | **Settings → Environment Variables** |
| Volver a publicar (Deploy → *Redeploy*) | Solo, con cada cambio en `main` (o **Deployments → Redeploy**) |
| Deployments → Settings → **Link a domain** | **Settings → Domains → Add** |
| Paso 2: base de datos y `npm run db:push` a mano | **Storage → Neon**; las tablas se crean solas al publicar |
| Paso 11: tareas programadas a mano | **Nada**: `vercel.json` ya las trae. `CRON_SECRET` es obligatoria; `CRON_TARGET_URL` no hace falta |

Lo demás —Stripe, Resend, Twilio, WhatsApp, OpenAI, Telegram— es idéntico:
mismas claves, mismas direcciones con tu nueva URL delante.

### Y si algún día montas servidores propios

Lo único que necesitas es Node y Postgres: `npm run build`, `npm run start`, y
un cron del sistema llamando a `npm run cron:reminders` y
`npm run cron:campaigns` con los mismos horarios del Paso 11.
