# Notas para quien retome esto

Decisiones que ya se tomaron, con el motivo. Si algo aquí parece un error
obvio, léelo entero antes de arreglarlo — casi todo lo que sigue **parece** un
error y no lo es.

## Qué es esto

Un **motor de cotización** para trabajo físico en casas, empezando por la
limpieza: apuntas un teléfono a una habitación y sale un precio defendible
(minutos, personas, coste).

Arquitectura con diagramas: `docs/ARQUITECTURA.md`.

## Hacia dónde va: tres caminos, una apuesta

Decisión del dueño (2 dic 2026). El motor es el mismo en los tres caminos.
Cuál de ellos es el negocio lo dirá el mercado cuando se empiece a vender:

1. **Un marketplace de personas individuales, como Uber.** Es la apuesta
   inicial. Alguien que sale de su trabajo y quiere un ingreso extra recibe
   una oferta en el teléfono (limpiar una casa, pintar una pared, sacar la
   basura) y decide si la acepta.
2. **El motor para empresas**, que lo usan con su gente. Sus métricas son el
   promedio de sus trabajadores.
3. **El motor para profesionales independientes** que tienen su propio
   servicio y sus propios clientes.

En los tres, lo que lo hace distinto es el motor: **nadie va a ciegas**. El
cliente sabe por qué paga lo que paga, y quien trabaja sabe cuánto esfuerzo es
antes de aceptar.

En el marketplace:

- **El dueño se inclina por que la plataforma ponga el precio, como Uber**:
  las horas del motor por el valor de la hora en esa ciudad. Quien trabaja ve
  las horas, la distancia y lo que gana, y decide. Lo que la gente acepta y
  rechaza es la oferta y la demanda, y de ahí se aprende cuánto vale la hora.
  Sigue abierta la otra opción: que cada persona ponga su tarifa y el cliente
  elija, como TaskRabbit.
- **Se paga el trabajo, no el reloj.** El cliente paga los minutos del motor.
  Quien va más rápido gana más por hora, y quien va más lento no encarece la
  casa. Es la regla del ritmo de más abajo, que no cambia.
- **El precio nunca sale de quién es el cliente**, y eso tampoco cambia: ni
  el barrio, ni los ingresos, ni lo que pagó antes. La distancia del
  trabajador sí cuenta, porque es trabajo.
- **Aceptar o rechazar es libre, sin castigo.** El GPS va solo mientras la
  persona está disponible o en un trabajo. Que cada uno elija qué acepta es lo
  que lo mantiene independiente.
- Seguro, verificación de antecedentes, calificaciones y beneficios para quien
  trabaja (membresías, ayudas), como en las apps grandes.
- Más adelante, con los mismos datos y con consentimiento: informes de estado
  de antes y después (administradores, Airbnb) y aseguradoras.

**Por decidir:**
- Qué pasa si nadie acepta: si sube la oferta, y si eso lo paga el cliente o
  sale del margen.
- Un mínimo por hora en cada ciudad, para que competir no sea bajar hasta
  donde nadie puede vivir.
- Cómo se cobra el viaje.
- El orden de salida. La propuesta es empezar con la gente de confianza de
  Klaudy en Brooklyn hasta medir que el precio acierta.

El marketplace que ya hay en el código (`Pro`, `JobOffer`, `Booking`,
`Payout` con Stripe Connect) es la base. Se amplía por fases, y preguntando.

## Reglas que no se rompen

### El modelo de visión NO calcula el precio

`lib/vision/analyzer.ts` solo puntúa suciedad (0–100, siete dimensiones) y
lista objetos. Su prompt dice literalmente *"Do NOT estimate time or price"*.
Los minutos y el dinero salen de `lib/vision/estimate.ts` y
`lib/vision/pricing.ts`, que son código determinista.

Mover el cálculo al modelo destruye tres cosas: precios reproducibles (el mismo
cuarto daría números distintos en cada llamada), la calibración (no puedes
ajustar la intuición de un modelo, sí un multiplicador), y la capacidad de
cambiar tarifas sin tocar el prompt.

### NO recalibres las constantes de tiempo con pocas muestras

`lib/vision/model.ts` parece inflado. Con la única jornada medida hasta hoy, el
modelo predice **86 min para una cocina que se hizo en 17,3**.

No lo bajes. Esa medición es de **un** apartamento limpio, con cronómetro por
tarea. Un cronómetro por tarea no cuenta desplazamiento, montaje, mover
muebles ni recogida — que en limpieza es 20–40% de la jornada y **sí se
factura**. Bajar la base a lo que dice el cronómetro subestimaría cada trabajo.

Falta un dato para resolverlo: **tiempo de puerta a puerta**. Hasta tenerlo, las
constantes son hipótesis y así están documentadas.

**Ese dato ya se puede medir: `/pilot/tiempo`.** El limpiador toca *Llegué* en
la puerta, cada cuarto según lo empieza, *Parar* cuando no está en ninguno, y
*Me voy* al salir. De ahí salen las dos cifras cuya diferencia es la constante
que falta: `startedAt → endedAt` es el puerta a puerta, y la suma de los
segmentos es el tiempo con las manos en los cuartos.

**El botón de *Llegué* no es decoración.** Si la sesión arrancara con el primer
cuarto, el puerta a puerta y el tiempo de tarea serían el mismo número y el
sobrecoste saldría 0% siempre — mediríamos con precisión justo lo que ya
sabíamos. Por eso es el primer botón y está separado.

`overheadSummary()` da la mediana entre trabajos, no la media: un día en que
alguien se dejó el reloj corriendo durante la comida arrastraría una media y no
habrá muestras suficientes para que eso se diluya en mucho tiempo. El panel
`/admin/timings` lo enseña arriba del todo y avisa por debajo de 5 trabajos.

Solapamiento conocido y deliberadamente sin resolver: `countertop` y
`backsplash` están en la tabla de objetos y `ROOM_BASE_MINUTES` probablemente
también cubre limpiar encimeras. Está explicado en `model.ts`.

### `/q/[slug]` nunca devuelve costes ni margen

Ese navegador pertenece al **cliente** de la empresa, no a la empresa. La API
v1 (`/api/v1/quote`) sí los devuelve porque la llama el servidor del cliente.
No unifiques las dos respuestas.

Cuota agotada responde vago a propósito ("temporalmente no disponible"): un
desconocido no debe enterarse de que el negocio llegó a un límite de
facturación.

### El detector de disparo no consulta al modelo

`lib/capture/scene.ts` decide cuándo disparar comparando miniaturas de 32×32 en
el teléfono. La alternativa obvia —preguntarle al VLM "¿ya está abierta la
nevera?"— sería un viaje de red por comprobación, cien veces por recorrido, en
casa ajena con mala señal.

No sabe qué es una nevera y no le hace falta: la app acaba de pedir que la
abran, así que el siguiente cambio grande es la nevera.

Umbrales medidos: puerta abriéndose 0,264 vs umbral 0,09; teléfono quieto 0,008
vs umbral 0,035. Si los tocas, vuelve a medir.

### Un armario cerrado no se puede estimar

Ordenado y desastroso **son la misma fotografía** con las puertas cerradas. En
la jornada medida eso fue el **55% del trabajo** (39 de 71 min).

Ningún modelo resuelve esto — no es falta de modelo, la información no está en
la imagen. Por eso existe el espacio `closet` en `lib/capture/guide.ts`, con
pasos que obligan a abrir la puerta. No intentes inferirlo.

### Los objetos tienen dos precios, no uno

`OBJECT_TIME_COST` es `{surface, deep}`. Pasar un paño por una nevera y limpiar
sus estantes se diferencian en un orden de magnitud.

Los minutos de objeto **no** se multiplican por `SERVICE_TIME_MULTIPLIER` — ya
vienen elegidos por servicio. Multiplicarlos otra vez cobra la profundidad dos
veces, que es lo que hacía el código antes.

Valores marcados `MEASURED` vienen de una jornada real. El resto son
estimaciones.

### El precio sale de lo que la cámara vio, nunca de quién es el cliente

`lib/vision/materials.ts` sube el precio cuando hay mármol, acero inoxidable o
grifería de acabado especial. Parece un recargo "a los ricos" y no lo es: es el
producto distinto y la pasada más lenta que esa superficie exige, y por eso cada
minuto cobrado sale escrito en la nota del cuarto junto al material que lo
causó. Un recargo que no se puede explicar a la cara del cliente no entra.

Lo que **no** entra, se pida como se pida:

- **Marcas.** El modelo tiene prohibido reportarlas y `knownMaterials()`
  descarta todo lo que no esté en la tabla. "Tiene un Sub-Zero" es cobrar por
  riqueza con un paso extra; si una cocina industrial da más trabajo, se captura
  la parrilla pesada, no el logo.
- **El código postal o los ingresos del cliente.** Nueva York tiene desde
  noviembre de 2025 la *Algorithmic Pricing Disclosure Act*: un precio fijado
  por un algoritmo con datos personales del consumidor debe llevar al lado la
  frase *"THIS PRICE WAS SET BY AN ALGORITHM USING YOUR PERSONAL DATA"*. Quien
  meta el ZIP del cliente en el cálculo está obligando a poner esa frase debajo
  del precio. (Esto no es consejo legal; antes de tocarlo, un abogado.)

Dos umbrales a propósito: se **avisa** al equipo con confianza ≥ 0,35 y se
**cobra** al cliente solo con ≥ 0,5. Un aviso de más no cuesta nada; uno de
menos cuesta una encimera; un minuto mal cobrado cuesta una discusión.

Los `extraMinutes` son **hipótesis sin medir**, pequeños adrede (toda la tabla
suma menos de 10 min por cuarto). Misma regla que las constantes de tiempo: no
se ajustan con cuatro trabajos.

Y las advertencias se calculan contra los productos **realmente planificados**
para ese trabajo: "el antical que llevas para la ducha marca el mármol del
lavamanos" solo existe cuando se conocen las dos mitades.

### Ordenar se cuenta, no se puntúa

El desorden era una nota de 0 a 100 que sumaba como mucho 12–14 minutos por
cuarto, por grave que fuera, y un fregadero lleno de ollas sumaba cero. Ahora el
modelo **cuenta** (`lib/vision/tidying.ts`): cosas a recoger, cuántas son de otro
cuarto, y platos por lavar. El código multiplica por segundos por cosa sacados de
MOST (el estándar industrial de medición de trabajo): recoger y colocar ≈ 10 s,
llevar a otro cuarto +15 s, lavar un plato u olla ≈ 40 s. Son **hipótesis**,
medidas en fábricas y no en limpieza; se corrigen con el cronómetro.

Tres reglas que parecen detalles y no lo son:

- **Recoger para poder limpiar se cobra siempre.** Nadie friega alrededor de
  cuarenta calcetines.
- **Llevar cosas a su sitio y lavar platos solo se cobran con un "sí".** Decidir
  dónde viven las cosas de otro no le toca al limpiador, y muchas empresas no
  lavan platos. Sin pregunta (scout caído, cliente viejo) no se cobra.
- **Cuando hay conteo, la nota de desorden deja de sumar minutos.** Si no, los
  mismos calcetines se cobran dos veces: como nota y como conteo. La nota sigue
  existiendo para la etiqueta de estado. Un cuarto **sin** conteo se cobra
  exactamente como antes.

### La nevera se cuenta, y todavía no se cobra

Pedido del dueño (11 dic 2026), después de ver un tutorial que cuenta núcleos
de células con visión por computadora. Hoy la nevera a fondo vale 12 minutos
fijos en `model.ts`, sin medir, esté llena o vacía.

- **Cuando una foto muestra la nevera abierta** (el paso «Dentro de la
  nevera»), el modelo cuenta lo que hay en cada estante, de arriba abajo, y en
  la puerta (`lib/vision/fridge.ts`). Una nevera cerrada no se cuenta: como el
  armario, la información no está en la imagen.
- **La regla de qué es "una cosa" está escrita una sola vez**, en
  `fridge.ts`: lo que hay que sacar a mano para limpiar el estante. Un paquete
  cerrado cuenta como uno, y los cajones y el congelador quedan fuera. Quien
  cuente a mano usa la misma regla (`docs/ANOTACION.md`). Si no, la
  comparación mide las dos reglas y no al modelo.
- **Se guarda en `observations` y en ningún otro sitio.** No llega a los
  minutos, ni al precio, ni al navegador. Sale en `/admin/timings` al lado del
  tiempo que tardó la nevera, que es justo la comparación pendiente. Un test
  vigila qué archivos lo leen.
- **Entra al precio solo cuando haya trabajos cronometrados** que muestren que
  el conteo explica los minutos. Entonces seguirá el patrón de ordenar: el
  modelo cuenta y el código multiplica.
- **Sin umbrales ni watershed.** Funcionan en un portaobjetos: manchas
  parecidas, fondo liso y luz controlada. Una casa es frascos tapados por
  cartones, de noche. Si el modelo cuenta mal, lo siguiente es un detector como
  segunda opinión, conectado detrás de `VisionAnalyzer`.

### Los platos se cuentan por pieza, y se cronometran

Pedido del dueño (18 dic 2026), después de lavar en 14 min un fregadero que
la IA contó como 20–25 platos.

- **Una pieza es lo que se lava por separado**: un termo, su tapa y la
  válvula de la tapa son tres. La regla está escrita una vez (`DISHES_RULE`
  en `lib/vision/tidying.ts`). La usan las dos miradas: la rápida, cuyo
  número oye el cliente ("Veo unas 30 piezas por lavar"), y la final, que es
  la que se cobra. Y la usa quien cuenta a mano (`docs/ANOTACION.md`).
- **Los platos se cuentan solo en `dishes`**, nunca también en `toClear`.
  Astra los contaba en los dos: las mismas ollas se cobraban por moverlas y
  por lavarlas.
- **Sin ancla.** El prompt decía "un fregadero lleno son 20 a 40". Sin esa
  frase, en la misma foto GPT-4o cuenta 15 (antes 20–25), las tres veces; Astra,
  26; Terra, el de ahora, 20–23. Se quitó igual: un conteo empujado por un
  número del prompt no se compara con el de una persona. Si el modelo se queda
  corto con las pilas, se corrige en el código y medido, no devolviendo el
  ancla.
- **«Platos» en el cronómetro** (`/pilot/tiempo`) sale en cada cuarto donde la
  IA contó platos, con botón y por voz ("platos" … "termino"; "lavaplatos"
  sigue siendo el lavavajillas). Lo previsto es piezas × `TIDY_SECONDS.dish`
  (40 s, hipótesis).
- **Sin un sí del cliente, el botón lo dice** ("no estaban en el precio"), y
  sus minutos van aparte. Cuentan como tarea (segundos por pieza), pero no en
  el cociente del cuarto ni en «¿duró lo cotizado?»: una cocina que salió como
  se predijo no puede parecer lenta por un fregadero que nadie pagó. Lo decide
  `outsideRoomPrediction` (`lib/workers/pace.ts`) con la profundidad
  congelada en el segmento: `deep` es un sí.
- **`/admin/timings` enseña los segundos por pieza**: el tiempo de «Platos»
  contra lo que contó la IA. Con las tapas contadas aparte, la pieza media
  puede salir más rápida que 40 s. **No se cambia con un fregadero**: es la
  misma regla que las constantes de tiempo.

### El plan del limpiador ordena el trabajo y no toca el precio

`lib/vision/plan.ts` saca de cada análisis el orden del día: primero se rocía
todo lo que necesita actuar (el producto más lento primero, para que su reloj
empiece antes), luego se limpia cocina → sala → dormitorios → baños, y un cuarto
nunca se termina antes de que su producto haya trabajado. Si no queda nada que
hacer mientras algo actúa, la espera se **dice**, no se esconde.

**Sus minutos suman exactamente `totalMinutes`.** El solapamiento que encuentra
es real, pero está construido sobre constantes sin medir, y un horario sobre
conjeturas da un número muy preciso y equivocado. Que cambie el precio es
trabajo del cronómetro, no de esta función.

Las reglas de química son lo único aquí que no admite descuido:

- **Cloro y ácido nunca a la vez en el mismo cuarto.** Si hay quitamoho, los
  ácidos (limpiador de inodoro, antical) se aplican después, con enjuague antes.
- **Un producto que caería sobre una superficie que daña no se usa en ese
  cuarto**, y el plan dice por qué y qué usar. El primer borrador avisaba "nada
  ácido sobre la piedra" y dos líneas después ordenaba antical en la ducha del
  mismo baño. Un aviso que el propio plan contradice no es un aviso.
- **Un producto que se queda dentro de un aparato** (inodoro, horno) sí se usa,
  con aviso de que no salpique.

Las frases para el equipo salen de las mismas que las preguntas al cliente
(`taskFor` en `upsell.ts`), para que lo que se vende y lo que se ordena hacer no
puedan describir trabajos distintos.

### El recorrido nunca deja un cuarto fuera sin decirlo

Hasta noviembre de 2026, un apartamento de 2 habitaciones, 2 baños, sala y
comedor filmaba la cocina, los dos baños y **una** habitación. La pantalla solo
decía "dejaré fuera 6 tomas de detalle". La IA nunca veía los otros tres
cuartos, así que el precio no los cobraba: cerca de un tercio del apartamento.

Ahora `buildPlan` (`lib/capture/guide.ts`) recorta en este orden, y solo lo
necesario: (1) los cuartos secundarios se quedan en paneo + una foto de cerca
(`core: true`), empezando por el último; (2) las tomas opcionales; (3) cuartos
enteros, **con su nombre** en pantalla. Cocina, baños y armario son
`keepWhole`: nunca se recortan. El tope subió de 24 a 36 fotos
(`MAX_GUIDED_FRAMES` y `MAX_FRAMES` del servidor van juntos; hay un test).

Desde el 29 nov el recorrido es **abierto** (sección siguiente): no hay lista
previa que recortar. `openSpace` aplica el mismo orden de sacrificio cuarto a
cuarto, y cuando ya no cabe nada el selector lo **dice** ("Ya no me caben más
tomas…") en vez de filmar algo que el precio no vería. `buildPlan` sigue para
expandir una selección conocida; los tests lo usan para revisar cada plantilla.

### El recorrido es un video que primero mira y después guía

Decisión del dueño (29 nov 2026), después de probarlo en su casa. El recorrido
era una sesión de fotos con un guion escrito de antemano: pedía la ducha
aunque en ese baño no hubiera ducha, y había que hacer scroll para encontrar
la cámara.

- **La cámara ocupa todo el teléfono desde que se abre** y se ve como una
  grabación: un contador `REC 0:12` y "Siguiente" en vez de "Tomar ya". Va
  montada con un portal en `document.body`. Dentro de la página quedaba 12 px
  más abajo, por debajo del encabezado y con una franja blanca encima. No la
  devuelvas al árbol de la página.
- **El video no se guarda.** Sirve para el precio y nada más: al análisis
  llegan los mismos fotogramas de siempre. `VISION_ARCHIVE_MODE` sigue con sus
  tres puertas.
- **Empieza saludando** (segunda ronda del dueño, el mismo día): "¡Hola!
  ¿Cómo te llamas?", luego "Hola, Ana. Empezamos cuando quieras. ¿Por qué
  parte de la casa quieres empezar?". El nombre se dice o se escribe, y se
  puede no darlo. Va a la empresa (WhatsApp, formulario del lead) y **nunca**
  al modelo ni al precio. `parseName` rechaza su propia pregunta oída de
  vuelta ("cómo te llamas" son tres palabras, y tres palabras son un nombre
  perfecto). El piloto no saluda (`greet={false}`): quien filma es del equipo.
- **Nadie hace la lista de la casa antes de filmarla.** Después de cada
  espacio: "Terminamos aquí. ¿A dónde vamos ahora?", hasta que la persona dice
  o toca **«Ya es todo»**. Se elige cualquier tipo de espacio las veces que haga
  falta: el segundo baño es "Baño 2" (`nextSpaceKey`). Por voz,
  `templateFromSpeech`; para terminar, `wantsToFinishWalk`, que **no** incluye
  "terminamos" porque el bot lo dice tras cada cuarto. Nada se elige solo si no
  contestan: no hay "primer espacio pendiente" al que caer, y adivinar en qué
  cuarto está alguien filmaría el equivocado. En la revisión, **«Falta un
  espacio — grabarlo ahora»** reabre la cámara en el selector sin perder nada.
- Al preguntar, el bot **nunca nombra cuartos ni dice "ya es todo"**, para no
  añadir uno ni terminar al oírse a sí mismo. Hay test. Por eso el comentario
  del cuarto que se deja ("El baño se ve muy bien") no va pegado a "¿A dónde
  vamos ahora?": si se oyera tarde, añadiría otro baño. Ese comentario abre la
  instrucción del cuarto siguiente, o se dice al terminar. Y `SAY_CHAT.done` ya
  no es "Ya está todo, gracias": es como la gente termina el recorrido.
- **Primero mira, después guía.** El paneo de cada cuarto va a la mirada
  rápida: una llamada por cuarto, nunca una por paso, con hasta 6 fotogramas
  en el orden del barrido. El modelo dice en qué fotograma está cada cosa.
  Los primeros planos salen **solo de lo que vio** con confianza ≥ 0,4
  (`stepsFromSeen`, `SEEN_STEPS`): si no vio ducha, no la pide.
- **En un solo sentido.** Los primeros planos siguen el orden en que las cosas
  aparecieron en el barrido (izquierda → derecha). Detrás van las cosas que el
  modelo no supo situar, y el suelo siempre al final. Ir de izquierda al
  centro y otra vez a la izquierda es lo que el dueño llamó "una locura".
- **El tope de 36 sigue, repartido sobre la marcha** (`openSpace`). Sin
  lista, nadie sabe cuántos cuartos vienen. Así que cada espacio recibe su parte
  al añadirse: cocina y baños, todo lo que quepa (las tomas opcionales se van
  primero); un dormitorio o una sala, el juego completo solo si después quedan
  `OPEN_RESERVE_FRAMES` (9) libres; si no, paneo + una de cerca; si no, solo
  paneo. Con 6 de reserva, un piso de 2 hab, 2 baños, sala y comedor se quedaba
  sin comedor. 2 tomas quedan siempre para "¿Me salté algo?"
  (`POINTING_RESERVE_FRAMES`), y ese botón desaparece al llegar a 36: la 37
  tumba la cotización entera. Mirar puede gastar menos de lo asignado
  (`allowance`), nunca más. Si vio más cosas de las que caben, se quedan las de
  más peso (`priority`).
- **Cada foto se codifica con el mismo techo** (`TOTAL_BUDGET_CHARS / 36`).
  Antes se dividía por las fotos del plan, pero un recorrido abierto no tiene
  plan cuando dispara la primera, y una pasada "después" más nítida que su
  "antes" compararía calidad de imagen, no suciedad.
- **Si la mirada falla, guion fijo.** El cuarto sigue con los pasos de
  `buildPlan` si no hay respuesta en 12 s, si falta la clave (modo
  demostración) o si no reconoce nada que guiar. El armario va siempre en su
  orden: cerrado, abierto, arriba, abajo. La segunda pasada (`fixedPlan`) repite
  exactamente lo que se filmó, sin mirar ni reordenar.
- **"Siguiente" se queda con lo que hay delante de la cámara**, igual que
  "listo". Para saltar se dice "saltar". Por eso ninguna frase del bot puede
  llevar "listo" ni "siguiente": dice "Ya puedes cerrarlos.", no "Listo,
  puedes cerrarlos.".
- El contador cuenta **dentro del espacio** ("Baño · 2 de 4"): un recorrido
  abierto no tiene total. Cambia después de mirar ("1 de 5" → "2 de 4"): es el
  plan nuevo del cuarto, no un fallo.
- Las preguntas siguen haciéndose al salir del cuarto, y solo sobre lo que se
  vio.
- **La charla del final empieza por la casa:** niños, mascotas y cada cuánto
  se limpia (pedido del dueño), y luego productos, día y aspiradora. Van a la
  empresa en `notes`, como el resto de la charla, y **no tocan el precio**: la
  suciedad se cobra por lo que vio la cámara (el pelo del perro incluido), y
  cobrar por quién vive ahí es cobrar con datos personales (ver *Algorithmic
  Pricing Disclosure Act* arriba). La pantalla lo dice: "Nada de esto cambia el
  precio". Un "sí" a secas a "¿tienes mascotas?" no es respuesta (no dice
  cuáles), y "niños" a secas tampoco (lo dice la pregunta).
- El botón de la cámara va **arriba**. En la portada es «Precio más exacto con
  la cámara», y en el formulario es el primer botón, antes de las
  habitaciones. El dueño lo buscaba debajo de los botones de tamaño.

### El bot habla de la foto, sin preguntarle al modelo

`lib/capture/quality.ts`: si la foto sale oscura, pide luz (en Android Chrome
enciende la linterna él mismo); si el teléfono no para de moverse, pide
sujetarlo; si el paneo es un manotazo, pide ir más despacio. Todo es
aritmética sobre la miniatura que ya existe, como el disparador.

La luz se pide **una vez por cuarto** (si la cocina no tiene bombilla, repetirlo
antes de cada primer plano es dar la lata); los demás avisos, una vez por paso:
un bot que insiste es un bot al que dejan de escuchar. Medido con una cámara
falsa a oscuras: avisa a los 2,8 s.

### El recorrido espera a la persona; el reloj no mueve nada

Decisión del dueño (30 nov 2026), después de usarlo en una cocina de verdad.
Antes, cada primer plano disparaba **a ciegas a los 9 segundos**
(`SETTLE_TIMEOUT_MS`) para que nadie se quedara atascado con el teléfono
quieto. En la cocina eso fue el teléfono adelantándose: "la estufa", "la
nevera", con él todavía en la puerta. Y al salir de la app seguía hablando,
porque el reloj seguía pasando pasos.

- **El paneo espera en la puerta.** Dice la instrucción más "Avísame cuando
  estés en la puerta" y no filma nada hasta que la persona dice «listo» o toca
  **«Empezar el paneo»**. Una vez empezado, el barrido sí tiene su duración
  (7 s) y termina solo. «Listo» a mitad lo termina con lo que lleva.
- **Un primer plano se toma cuando la persona apunta y se queda quieta**
  (`SettleWatcher`) o dice «listo». Si pasan `REMIND_MS` (15 s) sin nada, lo
  dice **una vez**, en voz y en pantalla, y sigue esperando. No vuelvas a
  meter un disparo por tiempo: hay un test que lo vigila. Para quien se queda
  quieto, el camino es el botón o «listo».
- **Salir de la app pausa el recorrido** (`visibilitychange`). Se calla,
  deja de escuchar, y `talk` no dice nada con la página oculta. Al volver, el
  paso empieza de nuevo desde su instrucción, y la cámara se reabre si el
  sistema se la llevó.
- **«Repite»** dice otra vez la instrucción. Lo que no es una orden no se
  adivina: la pantalla dice qué palabras entiende ("di «listo», «saltar» o
  «repite»"). Nunca en voz alta, porque se oiría a sí misma.
- **`SAY_WAIT` no puede llevar ninguna palabra de orden.** Se dice justo
  cuando la persona va a contestar. Lo vigila `tests/voice.test.ts`.

Los umbrales (`DARK_P90`, `PAN_TOO_FAST`) **no están medidos en un teléfono**.
Solo se midió la cámara falsa de Chromium, para garantizar que los tests no
disparan avisos. Son flojos a propósito. Mídelos con un teléfono antes de
tocarlos, igual que los de `scene.ts`.

### La conversación en vivo: el modelo habla, el recorrido decide

Decisión del dueño (1 dic 2026), después de la cocina del 30 nov: "que sea
como cuando estamos hablando en vivo". El reconocedor del teléfono oía
órdenes sueltas y no contestaba; ahora, donde hay clave, un modelo de voz en
tiempo real de OpenAI (`lib/live/`) oye, contesta al momento, se deja
interrumpir y ve la cámara. **El recorrido sigue siendo el que decide.**

- **El modelo no mueve nada por su cuenta.** Pide acciones con herramientas
  (`LIVE_TOOLS`), y `checkToolCall` las compara con lo que hay en pantalla:
  `take_shot` en un paneo sin empezar se rechaza, `choose_space` de un espacio
  que ya no cabe también. Lo que hacen las herramientas son las mismas
  funciones que los botones (`liveActRef`): un «listo» dicho y un «Siguiente»
  tocado no pueden hacer cosas distintas.
- **Lo que dice sale del mismo guion.** `talk()` no habla: le pasa la frase al
  modelo (`SAY NOW`) con el estado (`STATE`), y el modelo la dice con sus
  palabras. Lo que una herramienta provoca vuelve con su respuesta (ventana de
  450 ms), para que diga la instrucción siguiente y no "¡perfecto!" y luego,
  un turno después, la instrucción.
- **Un "sí" que suma minutos tiene que estar en lo que se oyó.** Las preguntas
  con `extraMinutes > 0` y el tipo de limpieza se comprueban contra la
  transcripción con los mismos `parseYesNo`/`parseDepth`. Sin transcripción o
  sin claridad, se rechaza ("pregunta otra vez o que lo toque"). Y una frase
  contesta **una** vez: el "sí" al horno no puede ser también el de la nevera
  preguntada después (salvo en el mismo turno: "sí, a los dos"). Hay test.
- **Nunca el precio.** No se le dice, no lo puede poner, y sus instrucciones
  le prohíben estimarlo. Tampoco juzga si la casa está sucia, ni describe
  gente, ni nombra marcas, ni el nombre de la empresa (el mismo texto serviría
  a un tenant). Hay test.
- **No dice las palabras de orden** (`SELF_HEARD_WORDS`) ni nombra cuartos al
  preguntar a dónde ir: la regla de "no se oye a sí mismo", contada al modelo.
- **Mira antes de disparar.** Cuando alguien apunta y se queda quieto, va una
  foto de 384 px (`check`): el modelo toma la foto o dice qué cambiar
  ("acércate un poco"). Dos miradas por primer plano; la tercera vez que se
  queda quieto dispara solo, como sin voz en vivo. Si no contesta en 6 s,
  decide el disparador. **Eso no es un disparo por tiempo**: lo que dispara es
  que la persona apuntó y se quedó quieta; el modelo solo podía frenarlo. La
  foto se borra de la conversación después de su respuesta (se paga en cada
  turno).
- **Salir de la app lo calla y lo deja sordo**: micrófono apagado, salida
  muda, respuesta cancelada.
- **Si se cae, sigue la voz del teléfono** con lo que faltaba por decir
  (`fallback`), y la pantalla lo dice. A los 25 minutos se corta igual: es
  dinero.
- **Solo en las páginas de Klaudy** (`QuickQuote`, `VideoQuote`, prop `live`).
  Nunca en `HostedQuote` (los clientes de un tenant gastando la clave de la
  plataforma), ni en el piloto, ni en una segunda pasada (`fixedPlan`). Hay
  test.
- **La privacidad se dice antes de abrir la cámara**: la voz y lo que enseña
  la cámara van a OpenAI; no guardamos la voz. El interruptor viene marcado
  donde se ofrece, y se puede desmarcar.
- **La clave del navegador es temporal** (`/api/live/session`): el servidor
  pide a OpenAI un secreto con la sesión ya fijada. 6 por hora por IP y 200
  al día por instancia (`LIVE_DAILY_LIMIT`); `LIVE_VOICE=off` lo apaga. Todo
  "no" es un recorrido con la voz de siempre, nunca un error.
- **Fechas que caducan**: `gpt-realtime` se retira el 20 ene 2027 (por eso se
  prueba antes `gpt-realtime-2.1`) y `gpt-4o-mini-transcribe` se apaga el 26
  feb 2027 (`OPENAI_REALTIME_TRANSCRIBE_MODEL`). Sin transcripción no se
  rompe nada: los "sí" que suman minutos se piden en pantalla.

La lógica está probada con una línea falsa (`tests/live.test.ts`,
`tests/live.spec.ts`). Contra OpenAI de verdad (1 dic 2026): acepta la
sesión completa a la primera (`gpt-realtime-2.1`, transcripción, ruido
`far_field`, `semantic_vad`, las 13 herramientas). Los eventos, el canal
`oai-events`, los mensajes `system`, las imágenes `input_image` y los ids
propios de las fotos coinciden con la referencia oficial.
`scripts/live-check.ts` repite la comprobación en una línea, sin abrir
conversación. **Lo que no está probado es una conversación de voz**: el eco,
la latencia y si el modelo sigue sus instrucciones solo se ven con un
teléfono, y el proxy de la sesión en la nube no deja pasar WebRTC ni
WebSocket. Esa prueba es del dueño.

Los tiempos (450 ms, 2,5 s de espera de transcripción, 6 s de mirada,
`eagerness: 'low'`, 25 min) son hipótesis con nombre, como todos los del
recorrido.

### Nada de lo que dice el bot puede ser una respuesta

El altavoz llega al micrófono y la protección es un temporizador: un resultado
que llega un segundo después de que el teléfono calla se cuela. Si la pregunta
hablada fuera "¿por encima, a fondo o de mudanza?", el teléfono podía oírse a
sí mismo y reservar una mudanza. Por eso las opciones van en pantalla y la voz
solo pregunta. `tests/conversation.test.ts` pasa cada frase del bot por cada
intérprete de respuestas; si añades una frase, tiene que salir vacía de todos.

Y lo que no está claro no es una respuesta: "no sé" o "sí, pero no el horno"
dejan la pregunta abierta. Un "sí" mal oído suma minutos a la factura de
alguien.

### Al modelo nunca se le dice qué va a ver

Probando en un coche, el recorrido pidió la cocina y el bot dijo "ya vi el
microondas". La mirada rápida le decía al modelo *"This is a kitchen"*, y el
análisis final le decía que los pies de foto eran la verdad y que usara su tipo
de cuarto "en vez de los píxeles". Dicho que era una cocina, encontró una.

Ahora:

- **Primero la escena, después los objetos** (`lib/vision/scout.ts`). El
  modelo dice qué muestran las imágenes (`scene`: un tipo de cuarto, `none`
  para un coche o una calle, `unclear` si no se distingue) y solo entonces
  lista. Con `none`, `coerceScout` tira todo lo que haya listado.
- **`sceneVerdict` se equivoca a favor de no molestar**: `unclear` nunca para,
  hace falta confianza ≥ 0,6, una cocina vista como sala es la misma cocina
  (planta abierta), y un cuarto distinto solo cuenta para cocina, baño y
  lavadero. Decirle a alguien en su cocina que no es una cocina es peor que no
  avisar.
- **Si no cuadra, no hay preguntas ni comentario**: el recorrido dice lo que
  parece ("Esto parece una oficina, y yo buscaba la cocina") y deja
  **repetirla** o **quitarla**. Quitada, sus fotos y sus pasos desaparecen: no
  llega al precio. Si la respuesta llega tarde, el aviso sale en la revisión.
- **En el análisis final los pies de foto agrupan, las imágenes deciden.** Un
  `[kitchen-1]` que muestra un coche sale como `none` y no se cobra
  (`notAHome`); si no queda ningún cuarto, la ruta responde `no_home` y la
  página dice "no vi el interior de una casa" en vez de dar un precio.
- **"¿Me salté algo? Enséñamelo"** en la revisión: el cliente apunta, la
  mirada rápida dice qué es ("Veo la lavadora") y la foto va al análisis con el
  pie "Algo que faltaba, señalado por el cliente". Se cobra si el modelo lo ve,
  como todo.
- **El modo demostración (sin `OPENAI_API_KEY`) se dice en pantalla.** Se
  inventa una cocina a partir del número de fotos; nunca puede parecer una
  cotización real.

La lógica está probada con el modelo simulado (`tests/room-check.*`), y con
Terra y fotos hechas con IA (29 dic): un coche filmado como cocina sale `none`
las seis veces y no llega al precio, y el baño de verdad que iba en la misma
petición sí. Una oficina filmada como cocina sale como oficina. Falta un coche
de verdad.

### Los daños se preguntan, no se cobran

`lib/vision/damage.ts`. Cuando el recorrido ve algo roto (pared, gabinete,
azulejos…) pregunta "¿Quieres que te contactemos para arreglar eso también?".
Un sí es un **aviso para la empresa**, nunca minutos ni precio: el motor no
cotiza reparaciones y no debe parecer que lo hace.

Lo roto también llega al plan del equipo como "ya estaba así en el recorrido",
una vez por cuarto. La conversación más cara de este oficio es "me rompiste el
gabinete".

Dos umbrales como en materiales: se pregunta al cliente con ≥ 0,6 (decirle
"veo un hueco en tu pared" sin que lo haya es un insulto) y se avisa al equipo
con ≥ 0,4. Solo tipos de la tabla: el modelo no puede colar descripciones ni
opiniones sobre quien vive ahí.

### La charla del final no toca el precio

Niños, mascotas, cada cuánto se limpia, productos, día y aspiradora
(`lib/capture/conversation.ts`). Va a la empresa en `notes` (WhatsApp,
formulario del lead), **no** en `focus`, que es lo que lee el modelo para saber
dónde mirar. El nombre del saludo tampoco va al modelo: va aparte, a la reserva.

La única respuesta que cambia algo es "ecológicos", y cambia el **plan**, no
el precio: el limpiahornos y el quitamoho con cloro se **sustituyen** (no se
quitan: el moho sigue ahí), y el ácido del baño sigue esperando al enjuague,
porque el peróxido y el ácido tampoco se mezclan.

### El informe del trabajo: dónde está el esfuerzo, sin minutos por cuarto y sin dinero

`/informe/<id>` (`lib/reports/job.ts`). Es lo que lee una empresa, o quien
va a hacer el trabajo, antes de aceptarlo: "unas 2 h 45; la mayor parte en la
cocina, que tiene grasa; el baño está limpio; no se vio pelo". Responde la
pregunta del dueño: ¿el precio es justo y dónde está el esfuerzo?

- **Los cuartos se ordenan, no se cronometran.** Van del que más trabajo da
  al que menos. En cada uno: "lo que más tiempo lleva: el horno y la
  campana", ordenado con la misma cuenta con que se cobró. Ni un minuto por
  cuarto: es la regla del cronómetro (un objetivo en pantalla es un objetivo
  al que se trabaja). Al plan se le quitan los minutos de los datos, no solo
  de la pantalla. Se quedan los tiempos de actuación de los productos
  ("déjalo actuar 20 min"): eso es química, no un objetivo.
- **Sin dinero.** Ni precio, ni coste, ni margen: el informe se manda a quien
  hace el trabajo.
- **Las horas llevan la misma banda que el precio** (`quoteSpread`, la misma
  función). El titular va redondeado a 5 min: "unas 2 h 32" promete una
  precisión que la banda de debajo desmiente.
- **Cada frase sale de un número, con plantilla.**
  - Los niveles APPA dicen la suciedad, y solo del nivel 3 en adelante.
  - Los conteos dicen qué hay que apartar.
  - Las tablas de materiales y de daños dicen el cuidado y "ya estaba así".
  - Nada lo escribe el modelo.
- **Lo fácil se dice igual de claro que lo difícil**: "solo hace falta
  mantenimiento en el baño", "no se vio pelo". En el texto no van adjetivos
  después de una lista de cuartos: "la cocina y el baño" no concuerdan con
  ninguno.
- **Con un "sí", sale todo lo contado, aunque sea poco.** Se pregunta desde 6
  platos y 5 cosas, pero un sí se cobra desde la primera: si el conteo final
  bajaba a 3, se cobraba y el equipo no lo leía. Un sí con conteo 0 va con lo
  que no se pudo cobrar.
- **Lo que pidió el cliente es una instrucción, y lo que no, no está en las
  horas.** Esto último se dice: los platos que nadie preguntó, o un "no" a la
  nevera en una limpieza a fondo. Un "sí" que el análisis final no pudo cobrar
  (no vio el horno) sale aparte, en ámbar, para confirmarlo antes de ir.
- **Lo que dijo el cliente viaja en `brief`**: el nombre, lo que escribió, la
  charla del final y los arreglos.
  - El servidor lo guarda junto al análisis (en el mismo `payload`, sin
    migración), y `getVisionAnalysis` lo separa al leerlo.
  - **Nunca llega al modelo ni al precio**, y la respuesta al navegador no lo
    devuelve. Hay un test que espía al analizador.
    `conversation.spec.ts` comprueba que el resto de la petición sigue
    limpio.
  - `coerceBrief` lo revisa campo a campo. Un campo raro se cae; la
    cotización sigue. Los arreglos solo pueden nombrar etiquetas de la tabla
    de daños.
- **Dos maneras de entrar, y ninguna más**: una sesión de admin, o un enlace
  firmado para ese informe.
  - El enlace (`lib/reports/link.ts`) es un HMAC con una clave derivada de
    `AUTH_SECRET` y dura 30 días.
  - Todo lo demás es 404, no una página de login: "esto existe, inicia
    sesión" ya le dice algo a un desconocido.
  - Con un enlace no se fabrica otro: solo el admin los genera.
  - Cambiar `AUTH_SECRET` anula todos los enlaces. En producción sin
    `AUTH_SECRET` no hay enlaces, en vez de enlaces firmados con una clave
    que está en el repositorio.
- **La página no lleva la marca de Klaudy** (`app/informe`, fuera de
  `(marketing)`), para que un tenant pueda usarla algún día. Pide que no la
  indexen y no manda el token en el `Referer`.

### Cotización → resultado: tres preguntas por precio, y quién contestó cada una

Pedido del dueño (7 dic 2026). `/admin/resultados` (`lib/outcomes/quote.ts`)
pone al lado de cada precio de la cámara: ¿lo aceptaron?, ¿duró lo cotizado?,
¿le gustó? El cronómetro ya decía si acertaron los minutos. Un precio que nadie
acepta está mal de una forma que el cronómetro no ve, y uno que cuadró en horas
con un cliente descontento también.

- **Nada se edita.** Cada toque es una fila de `QuoteEvent`, y corregir es otra
  fila. Cuenta la última de cada tipo y el historial queda.
- **Tocar el botón para reservar no es un sí.** Se guarda como
  `booking_intent` y sale como «Quiso agendar». La reserva se cierra en
  WhatsApp, donde la app no ve: el sí o el no lo marca el dueño.
  - Orden: lo que marca el dueño, luego un trabajo cronometrado, luego una
    reserva no cancelada, luego el toque.
  - Un "no" del dueño junto a un trabajo que sí se hizo se **enseña**
    (`despite`), no se resuelve solo: el cliente pudo volver otro día, o el
    trabajo fue con descuento.
  - Hoy ninguna reserva de `/book` se enlaza con su cotización
    (`attachAnalysisToBooking` no lo llama nadie), así que esa prueba todavía
    no llega.
- **Cada lado dice solo lo suyo** (`CUSTOMER_KINDS`, `OWNER_KINDS`). El cliente
  no puede marcarse aceptado, y el dueño no puede fingir un toque.
- **La duración es de puerta a puerta**, que es lo que se cobra, sumando a cada
  persona del equipo. Se juzga con la misma banda con que se dio el precio
  (`quoteSpread`), y el filtro de datos es el de siempre, `countsAsData()`.
  - **Se juzga la última visita, no la suma.** Un cliente semanal se
    cronometra cada lunes con la misma cotización; sumar esas visitas como
    si fueran un equipo diría que una cotización perfecta duró el doble.
    Sesiones a menos de una hora entre sí son la misma visita
    (`VISIT_GAP_MS`, hipótesis).
  - **Un cerrado tarde junto a quien sí tocó *Me voy*** se escala con el
    sobrecoste de los demás, para no mezclar puerta a puerta con
    cronómetro. Solo, usa sus cuartos y lo dice (`basis: 'rooms'`).
- **En «¿le gustó?» gana el cliente**: su respuesta, luego una reseña en la app
  (4★ o más es sí), luego lo que marque el dueño. Que al dueño le pareciera
  contento no pisa lo que dijo el cliente.
- **El enlace del cliente** (`/opinion/<id>`) firma con su propia clave
  (`feedback-link`), dura 60 días y solo contesta por esa cotización.
  - No abre el informe, que lleva quién vive en la casa.
  - Las claves por propósito se derivan de modo que los enlaces de informe ya
    enviados siguen abriendo. Hay test.
  - Sin enlace válido, 404.
- **La pregunta existe cuando existe el trabajo.** «¿Le gustó?» y el enlace
  aparecen al marcar la cotización aceptada. Preguntar por una limpieza que no
  se hizo es como el cliente descubre que el mensaje es automático. Y se
  pregunta sin género: «¿Te gustó cómo quedó?», no «¿Quedaste contento?».
- **Demostración y piloto.** Las cotizaciones del analizador de demostración
  se ven pero no cuentan en las cifras. Lo que filma el equipo en `/pilot` se
  guarda con `purpose: 'pilot'` y no sale. `purpose` filtra la pantalla, no es
  una barrera: quien lo falsifique solo esconde su propia cotización.
- **Nada de esto llega al precio**, ni de este cliente ni del siguiente. Subir
  o bajar el precio a quien rechazó o se quejó es cobrar con sus datos
  (*Algorithmic Pricing Disclosure Act*, arriba). Si algún día la aceptación
  informa la tarifa de una ciudad, lo decide el dueño, con totales. Un test
  vigila que nada que cotiza importe `lib/outcomes`.
- **Con menos de 5 respuestas, la cifra lo dice** (`FEW_SAMPLES`), como en
  `/admin/timings`.
- **Marcar es de quien gestiona reservas** (`bookings:manage`), el mismo
  permiso que comprueba la ruta. Los demás ven el tablero en solo lectura,
  en vez de botones que fallan.

### La cancelación se firma al reservar

Decisión del dueño (22 dic 2026): "mucha gente cancela a último momento".
Todo está en `lib/bookings/`.

- **Está apagada hasta que un abogado lea el texto.** La enciende
  `CANCELLATION_SIGNATURE=on` (`signing.ts`), y ponerla es decir que ya se leyó.
  - Apagada, nadie firma nada, ninguna página ni el chat hablan de un cargo, y
    una reserva sin firma se cancela gratis. El panel lo recuerda.
  - Lo que se firmó con ella encendida sigue valiendo si se apaga.
- **Las reglas** (`policy.ts`):
  - Hasta 24 horas antes, cancelar o cambiar la fecha es gratis, como la web
    siempre prometió.
  - Con menos de 24 horas, la fecha se puede cambiar **una vez** sin cargo.
  - Cancelar dentro de las 24 horas cuesta el cargo. También cuesta que quien
    va a limpiar llegue a la hora y no pueda entrar.
  - El cargo es **la mitad del precio más bajo de la cotización**, después de
    la promoción y sin impuestos. Las tres cifras (24 h, 50 %, una vez) son del
    dueño.
  - Pasada la hora de la limpieza, el cliente ya no puede cancelar ni mover
    desde su enlace (`started`): podía cancelar una limpieza ya hecha.
- **Después de un cambio tardío, cancelar siempre cuesta el cargo**, aunque
  falten días para la nueva fecha. Si no, mover tarde y cancelar pronto sería
  justo la cancelación tardía gratis que la política existe para evitar. El
  texto firmado lo dice. Por eso el cambio tardío solo pasa si la página lo
  avisó (`lateShown`): una página abierta desde ayer decía "gratis hasta…".
- **Sin firma no hay cargo.** Una reserva de antes, o hecha por otro camino,
  cancela gratis: nada se cobra con condiciones que nadie aceptó.
- **Se firma en el formulario** (`/book`), con tres cosas:
  - el texto completo, con la cantidad en dólares;
  - el nombre escrito a mano (no copiado del formulario: escribirlo es la
    firma);
  - una casilla.

  Se puede leer en español o en inglés, y se guarda el idioma en que se leyó.
- **Lo firmado se guarda palabra por palabra** (`BookingSignature`: texto,
  hash, cantidad, versión, IP y navegador). Se manda por correo, porque la ley
  de firma electrónica pide que la persona pueda quedarse con lo que firmó.
  Nunca se edita: un texto nuevo es una `POLICY_VERSION` nueva y una firma
  nueva.
- **Se cobra la cantidad firmada**, nunca recalculada después. Si la pantalla
  dijo otra (una promoción que aplicó el servidor y no la pantalla), no se
  reserva: se pide la firma otra vez con la cantidad correcta (409).
- **La tarjeta la guarda Stripe en su propia página** (modo setup, no cobra
  nada), y el servidor solo ve ids. El dueño eligió "1 y 2": tarjeta, y si no,
  factura.
  - El cobro va fuera de sesión y una sola vez por reserva: clave de
    idempotencia `late_fee_<ref>` y el historial.
  - Tarjeta rechazada o sin tarjeta: factura por la misma cantidad.
  - **Una respuesta perdida no es un rechazo.** Si Stripe no contesta, la
    tarjeta pudo cobrarse. Se repite con la misma clave (3 veces), luego se le
    pregunta qué tiene, y si tampoco, el cargo queda **«en duda»** y no se
    pide nada más. Antes contaba como rechazo, salía una factura, y el cliente
    podía pagar dos veces.
  - **«Mirar en Stripe»** (`checkUnclearFee`) resuelve la duda: solo pregunta,
    nunca cobra. Anota si se cobró o no, y se lo escribe al cliente, a quien
    se le dijo que se le diría. Si el correo no salió, o la reserva está abierta
    otra vez, el panel dice que falta decírselo.
    - "Stripe no tiene ningún cargo" vale como «no se cobró» solo pasados 10
      minutos: antes puede venir en camino. Y mientras la cancelación pueda
      seguir en marcha (no hay `fee_unclear`), espera ese tiempo siempre: la
      cancelación anota y escribe al cliente ella misma.
    - **Busca con la tarjeta que había al cancelar**, no con la última. Una
      guardada un día después es de otro cliente de Stripe, al que no se le
      cobró nada, y «no se cobró» llevaría a cobrar otra vez.
    - **Un rechazo de otra cancelación no contesta por esta** (`refusedBefore`):
      con él saldría una factura mientras el cobro nuevo puede entrar. Por eso
      cada rechazo se anota con su intento. Un cobro que entró cuenta siempre.
    - Sin tarjeta, mira la factura del cargo, que se anota (`fee_drafted`)
      antes de que pueda llegarle a nadie.
    - Sin Stripe, y sin rastro de que lo hubo, nadie pudo cobrar: queda
      «pendiente», no en duda para siempre.
  - Sin Stripe, el cargo queda «pendiente» en `/admin/bookings`.
- **Nada se edita** (`BookingChange`): cambios de fecha, cancelación, «no
  pudimos entrar», tarjeta y cobro son filas nuevas, como `QuoteEvent`.
- **La factura de la reserva se anula al cancelar** (`settleBookingInvoice`).
  Si nadie la pagó, Stripe deja de reclamarla. Si ya estaba pagada, el panel lo
  dice y la devolución la decide el dueño: nada se devuelve solo. Si Stripe no
  contesta, queda «sin anular», con su botón.
- **El cliente cambia o cancela desde su enlace** (`/reserva/<ref>?t=…`). Va
  firmado con su propia clave, como el del informe, y dura 400 días.
  - Antes de cada botón, la página dice qué cuesta.
  - Una cancelación con cargo solo pasa si la página mostró esa cantidad.
  - Sin enlace válido, 404.
- **«No pudimos entrar»** (`/admin/bookings`) solo vale para reservas firmadas
  y desde una hora antes del inicio (`NO_SHOW_FROM_HOURS`). Apretado por error
  días antes, cobraría a alguien que no hizo nada.
- **Al cancelar se retiran las ofertas.** Antes, un limpiador podía aceptar una
  reserva cancelada.
  - Al asignado le llega un SMS.
  - **Cancelar desde el panel es cancelar** (`setStatusByOwner`): hace lo
    mismo, nunca cobra el cargo, y pregunta antes. Era solo una palabra en una
    columna: el limpiador iba, y la factura seguía viva. Volver a abrirla avisa
    al asignado. **Al cliente no se le avisa**, y el panel lo dice.
  - **El panel dice si el SMS salió, no que va a salir.** Lo prometía antes de
    mandarlo, y sin teléfono en la ficha no se enteraba nadie. Se avisa hasta 4
    horas después de la hora (`PRO_MAY_BE_THERE_HOURS`, hipótesis): quien va
    tarde todavía puede estar en camino.
  - **Un paso que falla no detiene los demás** (`attempt`). La reserva ya dice
    «cancelada», así que nadie puede volver a apretar para lo que faltó.
  - **Primero se anota la cancelación, luego se avisa y se cobra.** Si el
    servidor se para esperando a Twilio o a Stripe, esa fila es lo único que
    dice que había un cargo. Los SMS y los correos esperan 10 s como mucho.
  - Reabrirla no devuelve las ofertas. «Re-offer» las abre otra vez, también a
    quien dijo que no: se les escribe que el trabajo es suyo si lo quieren, y el
    enlace les decía que no era para ellos.
  - «Re-offer» y «Assign» solo valen mientras la reserva busca a alguien
    (`needsPro`), y lo mira el servidor: la página del dueño puede llevar una
    hora abierta. Ofrecían una reserva cancelada, o se la daban a otro.
  - Si cambia la fecha, el trabajo sigue siendo suyo; si no le va, avisa.
    **Por decidir:** si debería volver solo al marketplace.
- **El primer recordatorio llega dos días antes** (`remind48Sent`), a la misma
  hora del día que la limpieza, y dice hasta cuándo es gratis. Uno que llegara
  justo al cerrarse la ventana parecería una trampa. Después de un cambio
  tardío no lo dice, porque ya no es verdad.
- **Mismo precio, mismo cargo.** No sale de quién es el cliente: ni historial
  ni barrio.
- **El chat la sabe** (`buildSystemPrompt`). Preguntado "¿me cobran si cancelo
  mi cita de mañana?", contestaba "no cobramos por cancelar". Hay test.
- **No es consejo legal.** En NY, un cargo de cancelación tiene que ser una
  compensación razonable, no un castigo. Y se llama "cargo", no "recargo": los
  recargos de tarjeta tienen su propia ley.
- De paso: el paso de contacto de `/book` se salía de la pantalla en casi
  cualquier teléfono. La fila del código de promoción pide unos 340 px; ahora
  se encoge (`grid-cols-1`, `min-w-0`).

### La factura se manda con el trabajo hecho

Decisión del dueño (23 dic 2026). Toda la web dice "solo se cobra después del
servicio", pero la factura salía al reservar, con vencimiento al día
siguiente. Y en una cuenta nueva de Stripe salía en $0: la línea se creaba
antes que la factura, y desde la versión 2022-08-01 de la API una línea suelta
no entra en la factura.

- **Se crea al marcar el trabajo COMPLETED** en `/admin/bookings`
  (`lib/bookings/invoice.ts`), en el mismo sitio que el pago al limpiador.
- **Una vez por reserva.** Si ya existe, no se crea otra, y cada llamada a
  Stripe lleva una clave de idempotencia de la reserva.
  - **Stripe repite un día su primera respuesta a cada clave, también un
    error**, y «Mandar la factura» fallaba hasta mañana: por un fallo suyo, o por
    algo que el dueño ya arregló allí. Cuando avisa de que está repitiendo un
    error (`Idempotent-Replayed`), se pide otra vez con otra clave
    (`invoiceStep`), siempre después de leer cómo quedó la factura. Eso puede
    crear otro cliente de Stripe, así que la clave de la factura lo nombra.
  - **Dos clics a la vez no pueden poner la línea dos veces**, que es cobrar el
    doble. Antes de repetirla se vuelve a leer la factura, por si Stripe dijo que
    falló habiéndola puesto. Y las claves siguientes se cuentan (`_1`, `_2`), sin
    mirar el reloj: así los dos clics piden lo mismo.
  - **Nunca en el cobro a la tarjeta ni en el pago a quien limpia**: ahí otra
    clave es pagar dos veces.
- **Primero la factura, después su línea dentro de ella**, luego se finaliza y
  al final **se manda** (`/send`). Una factura hecha por la API no avanza sola:
  sin `/send`, Stripe no le escribe a nadie, y el cliente nunca la recibía.
  Hay un test de cada paso.
- **Se le pregunta a Stripe qué es la factura**; lo anotado no basta. Una vieja
  salió en $0, y a esas Stripe las llama «pagadas». Una anulada o en $0 se
  cambia por otra nueva, con otra clave: con la vieja, Stripe devuelve la vieja.
  Una de antes del 23 dic (no lleva `metadata[kind]`) nunca se mandó, aunque el
  registro diga SENT, y no resta la promoción: si nadie la pagó, se anula y sale
  otra con la cantidad de ahora.
- **DRAFT es "el cliente no la tiene"**: sin Stripe, a medias, hecha y sin
  correo, o una vieja que Stripe todavía no dejó anular. SENT solo se escribe
  cuando Stripe aceptó mandarla. El panel dice en qué quedó, con «Mandar la
  factura» o, si se canceló, «Anular la factura».
- **Con una clave de prueba, Stripe no manda correos**, aunque conteste que sí.
  El panel lo dice. Que el correo llega solo se ve con la clave real.
- **La cantidad es la de antes** (el punto medio de la cotización) **menos la
  promoción** que vio el cliente. Antes no la restaba.
- **La tarjeta guardada al reservar no se usa para esto**: el cliente la
  autorizó solo para el cargo por cancelación tardía.
- Las facturas de reservas anteriores se siguen anulando al cancelar
  (`settleBookingInvoice`).
- **Por decidir:** el impuesto. El formulario enseña el precio con el impuesto
  incluido, y la factura cobra el punto medio sin impuesto, como antes.

### Dos idiomas completos, no veinte a medias

El recorrido habla y entiende **español e inglés** (`lib/capture/lang.ts`,
`copy.ts`). "Completo" quiere decir las dos mitades: el bot dice cada frase en
ese idioma **y** entiende las respuestas en él. Un idioma nuevo entra solo con
las dos mitades y con sus frases pasadas por los tests de "no se oye a sí
mismo". Un bot que habla ruso pero no entiende "да" es peor que uno que dice
con honestidad que habla dos.

El idioma por defecto sale del teléfono (`navigator.languages`, sin cookies ni
permisos) o del idioma de la página, y la pantalla de planificación **siempre**
deja cambiarlo: mucha gente aquí tiene el teléfono en inglés y prefiere
español. Si el teléfono está en un idioma que no hablamos, se dice ("Tu
teléfono está en ruso. Por ahora hablo español e inglés").

Tres cosas que se quedan en español aunque el cliente hable inglés, a
propósito: los **pies de foto** que lee el modelo (dos idiomas serían dos
formas de describirle el mismo horno), las **notas para la empresa** (las lee
la empresa, no el cliente) y las **instrucciones del plan del equipo**. Que
una empresa trabaje en inglés será un ajuste por empresa, no una suposición.

Las respuestas se entienden en los dos idiomas a la vez, hable el bot el que
hable: en casa se mezcla ("yes, a fondo").

### El comentario de cada cuarto sale de los números, no de la IA

"La cocina se ve muy bien; lo que más trabajo va a dar es la campana, que tiene
grasa" (`lib/vision/remarks.ts`). La mirada rápida puntúa cada objeto de 0 a 3
con un problema de una lista fija, y la frase se arma con plantillas. No se
deja escribir a la IA por dos motivos: un modelo amable dice "¡tu cocina está
genial!" de una cocina que luego cobra como sucia, y el texto libre puede
describir a la gente además de la estufa. "Impecable" solo con dos o más
objetos vistos limpios.

Se dice una vez por cuarto, al salir: antes de su primera pregunta, o al
principio de la siguiente instrucción, y en ese caso el paso **espera** a que
termine de hablar antes de empezar el paneo.

### El recorrido enseña lo que vio, en su sitio

Pedido del dueño (21 dic 2026), después de un video de un modelo que
etiquetaba cada reloj de un mercadillo. Todo es pantalla: no cambia el precio
ni lo que se filma.

- **«Lo que vi».** Después del paneo salen las fotos del barrido con una
  etiqueta donde la mirada rápida vio cada cosa ("Campana · grasa", "Fregadero
  · 24 piezas"), y un círculo en lo primero que hay que filmar, en el orden del
  barrido. El modelo da el nombre del catálogo, la foto y el sitio (`x`, `y`,
  de 0 a 1). Las palabras salen de tablas (`lib/vision/tags.ts`), igual que el
  comentario del cuarto.
- **Las 97 cosas del catálogo tienen etiqueta**, no solo las 40 que el
  comentario puede decir en voz alta: lo que la IA reconoce, se ve. Hay test.
- **Sin precio, sin minutos y sin marcas.** El precio sale una vez, al final,
  del análisis completo. Una etiqueta con "+14 min" sería un segundo precio que
  el de verdad contradice, y la marca sería cobrar por lo que costó la cosa.
- **Solo lo que el recorrido se atrevería a pedir**: confianza ≥ 0,4, el mismo
  corte que `GUIDE_AT_CONFIDENCE`. La palabra de suciedad, solo desde "sucio"
  (2 de 3). Como mucho 7 etiquetas por foto, las de más trabajo; dos en el
  mismo punto, se queda la de más trabajo. Algo que el modelo no supo situar no
  se pone sobre la foto, pero sale en la tarjeta del cuarto y sigue en el
  precio.
- **El sitio solo lo da un modelo que sabe situar.** Terra sabe: dibujadas sobre
  las fotos de prueba (29 dic), las etiquetas caen encima de cada cosa.
  - GPT-4o lo ponía todo en el centro (0,5; 0,5), y cuando el prompt traía un
    ejemplo con números, copió esos números. Por eso el ejemplo dice
    `0.0-1.0`, sin números.
  - `seenTags` no pone ninguna etiqueta en la foto si todos los sitios son el
    mismo punto: «Lo que vi» no sale. La tarjeta del cuarto sí, porque solo
    necesita los nombres.
- **La mirada rápida puede llevar su propio modelo** (decisión del dueño, 22
  dic 2026): `OPENAI_SCOUT_MODEL` (`scoutModel()` en `scout.ts`); vacío, el
  mismo del análisis. Era para dibujar etiquetas mientras GPT-4o ponía el
  precio. Con Terra ya no hace falta, y queda para probar otro sin tocar los
  minutos.
  - Lo que se pregunta y lo que se le dice al cliente ("Veo unas 26 piezas")
    sale de la mirada rápida; lo que se cobra, del análisis final. Pueden no
    cuadrar, y con dos modelos pasa más. Un "sí" que el análisis final no pudo
    cobrar sale aparte en el informe.
  - `/admin/vision` dice qué modelo usa la mirada rápida cuando no es el del
    análisis. La tabla de modelos es solo del análisis que pone el precio.
- **«Lo que vi» espera a la persona, y mientras está, el primer plano no
  mira.** Quien lee las etiquetas sostiene el teléfono quieto, y un teléfono
  quieto dispara: habría fotografiado la puerta como si fuera el fregadero.
  «Empezar», «listo» y la voz en vivo lo cierran con la misma función
  (`primaryAction`). «Saltar» también lo cierra, sin saltar el primer plano,
  que todavía no se ha pedido. Hay test.
- **El recuadro verde** sale cuando el teléfono se queda quieto delante de un
  primer plano. Es solo un dibujo: lo que dispara sigue siendo la persona quieta
  o «listo».
- **La tarjeta del cuarto es un renglón**: lo hecho (✓ y lo que se vio), lo
  actual y lo que falta. En la maqueta era un bloque, y en un teléfono tapaba un
  tercio de la cámara.
- **Falta que las etiquetas sigan a la cámara en vivo.** La idea es que la nube
  reconozca (todo el catálogo) y el teléfono solo siga el sitio, sin saber qué
  es. Un detector dentro del teléfono solo conoce lo común (nevera, horno,
  inodoro), no la campana ni la ducha. La batería no es el problema en un
  recorrido de 2 a 4 minutos (el dueño).

### El archivo de fotogramas viene apagado

`VISION_ARCHIVE_MODE=off` por defecto. Guardar fotos del interior de casas
ajenas es un tipo de responsabilidad distinto a guardar números. Tres puertas:
modo, consentimiento del cliente, y base de datos. No relajes ninguna.

### La identidad del software no es la de la empresa de limpieza

`lib/config/site.ts` es Klaudy, la empresa que limpia en Brooklyn.
`lib/config/engine.ts` es el motor que se le vende a **otras** empresas de
limpieza — incluida, algún día, una que compite con Klaudy a tres calles.

Todo lo que ve un tenant (registro, correos de aviso) lee de `engine`, nunca de
`site`. No es pulcritud: una empresa que se registra y recibe un correo firmado
"enviado por Klaudy" acaba de enterarse de que su proveedor es su competencia, y
lo lógico es que cierre la cuenta. Hay un test que lo vigila.

El nombre sale de `NEXT_PUBLIC_ENGINE_NAME` porque todavía no está decidido. El
valor por defecto es deliberadamente soso: un marcador que describe la cosa se
arregla luego, tomar prestada la marca de limpieza no se nota hasta que es tarde.

### En Vercel: plan Pro, y las tablas solo las cambia producción

Decisión del dueño (5 dic 2026): la app se publica en Vercel. Replit era
lento, y en sus pruebas se usaba el botón Run, que es el modo desarrollo. El
repositorio ya estaba conectado a dos proyectos de Vercel (`uberserviciosapp`
y `visionhome`), y **cada publicación fallaba en 0–1 s**, antes de construir.
Los pasos están en `SETUP.md` → *Publicar en Vercel*.

- **Plan Pro, no Hobby.** Los recordatorios corren cada hora (`vercel.json`), y
  Hobby rechaza la publicación entera con una tarea más frecuente que diaria.
  **No los pases a una vez al día** para que quepa: el aviso de 2 h antes
  tiene una ventana de ±1 h (`app/api/cron/reminders`) y dejaría de llegar.
- **Las tablas las cambia `scripts/vercel-build.mjs`**, el `buildCommand` de
  `vercel.json`.
  - Hace `prisma db push` **solo en producción** y por la dirección directa
    (`DATABASE_URL_UNPOOLED`).
  - Las *previews* comparten la base de datos: con Neon gratis no tienen rama
    propia. Una rama sin fusionar no puede cambiar las tablas de la app viva.
  - **Nunca `--accept-data-loss`**: un cambio que borraría datos tumba el
    build, y sigue publicada la versión anterior.
  - **El cliente de Prisma se genera en cada build**, además de en
    `postinstall`. Vercel restaura `node_modules` de su caché, y un cliente
    viejo no conoce las tablas que trae esa misma publicación.
  - **Con solo la dirección del pooler, el build se para** y dice que falta
    `DATABASE_URL_UNPOOLED`. Un pooler en modo transacción (el de Neon, o
    Supabase en el puerto 6543) no puede cambiar tablas, y sin este aviso
    fallaba cada publicación con un error de *prepared statements*.
- **`DATABASE_URL` es la dirección con pooler**, y la gestiona la integración
  de Neon. `lib/db-url.ts` le añade `pgbouncer=true`, que Prisma necesita
  detrás de PgBouncer. En `SETUP.md` está la misma regla puesta a mano para
  Supabase.
- **Sin base de datos, Vercel no guarda nada**: las copias de la app aparecen
  y desaparecen, y la memoria se va con ellas. Los límites por instancia
  (`LIVE_DAILY_LIMIT`, los de por IP) son ahí más flojos que en un solo
  servidor.
- **Las tareas programadas no corren en producción sin `CRON_SECRET`**
  (`lib/cron-auth.ts`). Antes, sin clave corrían para cualquiera, y el
  repositorio es público: cualquiera podía lanzar una campaña a todos los
  clientes con solo ver la ruta. En desarrollo siguen corriendo sin clave.

### El registro público no funciona sin base de datos, y por eso se niega

Un slug es único porque Postgres tiene un índice único encima. La memoria no
puede prometer eso: vive dentro de **una** instancia, así que en un hosting con
varias (Replit autoscale) una segunda empresa se registra contra un almacén
vacío, se queda con el slug de la primera, y su `/q/<slug>` empieza a responder
como la recién llegada. La primera no se entera: sus clientes simplemente
aparecen en la competencia.

Esto pasó de verdad en pruebas locales, no es teoría.

Todo lo demás en la app aguanta sin base de datos. Esto no, así que
`/api/tenants/signup` devuelve 503 y `/empezar` enseña un aviso en vez del
formulario. No lo "arregles" quitando la comprobación.

### El ritmo de cada persona es un cociente, y nunca toca el precio

`lib/workers/pace.ts`, diseño en `docs/APRENDIZAJE.md`. No aprende "minutos
de cocina": aprende **minutos reales ÷ minutos que el motor predijo para ese
mismo cuarto**. La grasa y el tamaño ya están dentro de la predicción, así que
el cociente se lee con 8 cuartos en vez de con un año de tabla
persona × tarea × estado.

- **Nunca en el precio del cliente.** Agenda, tamaño del equipo, oferta al
  limpiador ("para ti, unas 3 h"), fortalezas. Un limpiador lento no encarece
  una casa, y al cotizar aún no hay nadie asignado.
- **Lo predicho lo pone el servidor**, leído del análisis guardado
  (`lib/workers/job.ts`), y se congela en el segmento. El teléfono solo dice
  qué cuarto ("bathroom-2"). Un predicho que manda el teléfono es un cociente
  que elige el teléfono.
- **Cada persona contra la mediana real del equipo, no contra la mezclada.** La
  mezcla tira hacia la referencia con pocos datos; dividir por ella haría que
  un equipo de uno pareciera más rápido que sí mismo. Hay test.
- **`source: 'test'` no entra en nada**, y el filtro es uno: `countsAsData()`.
- **Nada se borra.** *Está mal* marca el segmento; un cuarto rehecho
  (`QualityCheck` `redo`) no cuenta para el ritmo; dos personas en un cuarto
  (`together`) cuentan una vez, para el equipo.
- **Un trabajo olvidado abierto se cierra donde acabó su último cuarto**
  (`closedLate`), nunca "ahora": eso registraría una visita de veinte horas
  y arruinaría la mediana del sobrecoste.
- **El limpiador no ve lo predicho de cada cuarto mientras trabaja.** Un
  objetivo en pantalla es un objetivo al que se trabaja.
- **Los cocientes de todas las empresas se juntan** para la capa global
  (decisión del dueño, 24 nov 2026); sus clientes (`TenantLead`) no. Una
  casilla global solo publica con **3 empresas y 20 cuartos**: si la llena una
  sola, es la cifra de esa empresa con otro nombre.
- **Sin edad ni complexión.** No es un olvido del esquema: con 8 cuartos el
  número propio gana a cualquier media por grupo, y la experiencia (trabajos
  registrados) ya está medida. Motivos en `docs/APRENDIZAJE.md` §5b.

Todos los cortes (8, 30, 25%, 3 empresas, 20 cuartos, 30% de sobrecoste por
defecto) son hipótesis con nombre en el código, como las constantes de tiempo.

### El esfuerzo se mide por persona: pasos, inclinaciones y qué tan duro fue

Pedido del dueño (5 dic 2026), ordenando una casa con juguetes por todas
partes: "siempre terminas haciendo varios viajes". Se mide como en el
deporte, con carga externa y carga interna (`docs/APRENDIZAJE.md` §5c).

- **Pasos e inclinaciones los cuenta el teléfono** (`lib/workers/motion.ts`),
  por cuarto, **solo en manos libres**. Allí la pantalla sigue encendida; en
  el bolsillo el navegador deja de oír los sensores, y medio conteo parecería
  uno entero. Sin muestras, el campo queda **vacío, nunca en 0**.
- **El contador cuenta oscilaciones, no alturas.**
  - Un paso tiene que subir 1,2 m/s² desde el valle anterior. Un umbral de
    altura perdía los pasos suaves y los dobles (talón y despegue).
  - Más de 3 pasos por segundo no es caminar: corta la racha.
  - Solo cuentan rachas de 4 o más pasos.
  - Pasar el paño o la mopa mueve el teléfono de lado y no cuenta.
  - "Arriba" se aprende de cómo va puesto el teléfono. Una inclinación es
    pasar de 45° durante 0,6 s.
  - Todos los cortes son hipótesis (`MOTION_RULES`), probadas solo con
    señales sintéticas (`tests/motion.test.ts`). Lo que no ve: agacharse con
    la espalda recta, y el teléfono en la cabeza confunde mirar abajo con
    inclinarse. `MOTION_VERSION` va con cada conteo, y los sensores crudos se
    guardan para recontar.
- **Las peticiones del cronómetro van de una en una.** Los botones se
  esperan entre sí (`busy`), pero una orden dicha no: dos en camino contaban
  sus pasos desde el mismo punto, y la cocina y el horno se quedaban cada uno
  con la misma caminata. Ahora van en cola, y cada orden de voz se decide al
  llegar su turno, con el cuarto que el servidor acaba de confirmar.
- **Apagar manos libres a mitad borra la cuenta del trabajo.** El total sale
  vacío: medio conteo parecería el trabajo entero.
- **"¿Qué tan duro fue hoy?", 1–10, en *Me voy*.** Es opcional, como "¿cómo
  llegas?", y vale para cualquier modo. Es la mitad interna. La pantalla dice
  que no cambia ningún precio.
- **Sin edad, otra vez.** El dueño lo pidió: "en cada nivel de edad el
  esfuerzo es distinto". Es verdad, y por eso se mide el esfuerzo de cada
  persona en vez de suponerlo por su edad. Motivos en `docs/APRENDIZAJE.md`
  §5b, ahora con el legal: en Nueva York los independientes están protegidos
  contra la discriminación por edad desde 2020. Hay un test que vigila que
  `Worker` no tenga edad ni cuerpo.
- **Todavía no entra en ninguna estimación ni precio.** Primero se mide. Lo
  primero que corregirá, con trabajos suficientes, son los 15 s por cosa
  llevada a otro cuarto (`TIDY_SECONDS.elsewhere`).

### Manos libres: la voz marca, la cámara graba, y el teléfono no habla

`components/pilot/HandsFree.tsx`. El teléfono va en la cabeza o el pecho, no
se puede tocar, así que cada cuarto **y cada objeto** se marca diciéndolo
(`lib/workers/voice.ts`): "horno", "baño dos", "termino".

- **Contesta con pitidos y vibración, nunca hablando.** Un teléfono que dijera
  "horno" se oiría y abriría el horno otra vez. Misma regla que el recorrido.
- **"Termino el horno" para; no empieza el horno.** Se mira parar antes que
  objeto, y objeto antes que cuarto ("poceta" es el inodoro, no el baño). Decir
  lo que ya está en marcha no lo parte en dos. Hay tests.
- **Solo se cronometran objetos que el recorrido vio**: sin predicción no hay
  cociente que aprender, así que un objeto que no estaba no hace nada.
- **El video no lleva audio.** Solo se usan las órdenes dichas: archivos más
  pequeños y ninguna conversación ajena grabada dentro de una casa.
- **Cada parte de 30 s se escribe primero en el teléfono** (IndexedDB) y se
  borra solo cuando el almacenamiento confirma que llegó. Un sótano sin señal
  retrasa la subida; no pierde película.
- **Los bytes van del teléfono al almacenamiento** con una URL firmada
  (`lib/storage/s3.ts`, SigV4 sin SDK, probado contra el ejemplo publicado de
  AWS). El servidor nunca los recibe. Sin las cuatro variables `STORAGE_S3_*`
  el video se queda en el teléfono y se guarda al final como ZIP.
- **El segundo 0 del video está en la hora del servidor**, el mismo reloj que
  los cuartos: inicio del cuarto − inicio de la grabación = dónde está en el
  video. El teléfono mide con su reloj monotónico y una corrección medida
  contra el servidor (`lib/recording/format.ts`).
- **Esto no es el archivo de fotogramas del cliente.** `VISION_ARCHIVE_MODE`
  sigue apagado con sus tres puertas; esto es video del equipo en su trabajo,
  en su propia tabla (`JobRecording`).

Los umbrales del video (480p, 15 fps, 0,8 Mbit/s, partes de 30 s) están
puestos, no medidos en un teléfono de verdad: batería y calor en 3 horas están
por medir.

### Lo crudo no se toca; lo que se concluye va al lado

`docs/DATOS.md`. El video, los sensores, los eventos y lo que declaró el
limpiador son la capa **cruda**: se escriben una vez y no se editan. Todo lo
que alguien concluye de ellos va **al lado**, con autor y versión.

- **Cada parte de video es un archivo completo.** Un `MediaRecorder` nuevo
  cada 30 s, con 300 ms de solape (`components/pilot/capture.ts`). El
  `timeslice` de un solo grabador, que era lo de antes, da trozos de UN archivo
  donde solo el primero tiene cabecera: perder el 3 arruinaba del 4 en
  adelante. No vuelvas a él.
- **Un recibo se escribe una vez** (`recordPiece`). Uno repetido con otra huella
  se anota como `piece_conflict`, nunca se aplica.
- **Los eventos son idempotentes por `seq`**: se reenvían sin miedo (reintento,
  `sendBeacon` al cerrar, recuperación al día siguiente).
- **La recuperación no toca grabaciones vivas**: ni las de esta página
  (`ACTIVE_RECORDINGS`) ni las de otra pestaña (latido de menos de 3 min).
  Recuperar una grabación en marcha la cerraría a mitad de trabajo.
- **Sin los dos consentimientos no se graba**, y lo decide el servidor, no la
  pantalla. El texto está versionado: cambiarlo obliga a pedirlo otra vez.
- **El pipeline (`pipeline/`, Python) no escribe bajo `recordings/`**, salvo al
  importar un ZIP cuyas huellas coinciden con las del teléfono. Sus salidas
  llevan `PIPELINE_VERSION`; si cambias lo que produce un paso, súbela.
- **Los hallazgos de calidad nombran defectos, no los arreglan.** Un hueco
  explicado por una pausa de privacidad es `info`; uno sin explicación,
  `warning`. Se resuelven con `resolvedAt`, no se borran.
- **Corregir una etiqueta es una fila nueva** con `supersedesId`; la de la
  máquina sobrevive.
- **`lib/recording/format.ts` y `pipeline/klaudy_pipeline/formats.py` son
  espejo** (nombres de piezas, formato de sensores). Cambia los dos o ninguno.
- **Nada se borra solo.** `purge` sin `--apply` solo cuenta.

Pruebas: `npx tsx --test tests/recordings.test.ts` y, con `DATABASE_URL`,
`pipeline/.venv/bin/python -m pytest pipeline/tests` (crea y borra su propio
esquema; no toca las tablas de la app).

### El modelo es GPT-6.1 Terra, y sus minutos no son los de GPT-4o

Decisión del dueño (29 dic 2026): OpenAI apaga GPT-4o el 14 ene 2027. Hay un
solo nombre, `DEFAULT_MODEL` en `lib/vision/models.ts`, para el análisis, la
mirada rápida y el chat. Las tres variables de entorno van vacías.

- **Da más minutos con las mismas fotos, y no se compensa con un factor.** 201
  frente a 154 con 13 fotos hechas con IA. Con la estufa y el microondas del
  dueño (12 dic), 60 frente a 48 antes de limpiarlos y 52 frente a 37 después.
  - La mitad de lo de más está en las fotos: la encimera, los azulejos, el
    acero, y una estufa que GPT-4o llamaba horno.
  - **La otra mitad es que es más severo, también con lo limpio.** Esa estufa
    recién limpia tiene grasa 10 para GPT-4o y 35 para Terra: el metal es viejo.
  - El modelo viejo no es la referencia. Si los minutos aciertan lo dice el
    reloj (`/pilot/tiempo`), y las tablas siguen sin medir. Con pocos trabajos
    no se tocan: es la regla de siempre.
  - Los precios de antes y de después no se comparan.
- **El desgaste no es suciedad** (`WEAR_RULE` en `lib/vision/appa.ts`): se
  puntúa solo lo que una limpieza quitaría. Escrita una vez, para el análisis,
  la pantalla del piloto y `docs/ANOTACION.md`. Hay test.
  - Medida en siete parejas de antes y después (dos de esa cocina y cinco fotos
    limpiadas con IA), cinco veces cada una: las siete limpias bajan de nota
    (de 30 a 23 en promedio) y las sucias se quedan donde estaban (59 y 58).
    **Ayuda, no lo cierra**: 14 de 35 miradas a algo limpio siguen por encima
    de 30 (antes, 19).
  - Pensar más (`medium`, `high`) o mandar la foto en detalle alto no cambia
    nada. Otra frase ("¿qué tendría que quitar todavía quien limpia?") bajaba
    la nota de todo, también de lo sucio: no la pongas.
  - La mirada rápida puntúa cada cosa de 0 a 3 y ya distinguía lo limpio de lo
    sucio. Ahí la regla no hace falta.
  - **Lo siguiente son parejas de antes y después de casas de verdad**: la
    misma foto, desde el mismo sitio. Se sabe cuál está más limpia sin medir
    nada, y es la prueba que descubrió esto. Una foto suelta no lo enseñaba: la
    primera comparación mezcló la estufa ya limpia con otra cocina y le daba la
    razón a Terra.
- **Por qué Terra y no otro**: Luna es diez veces más barata y se deja el moho.
  Sol cuesta más del doble y Astra unas nueve veces más, por detalles pequeños
  (repisas de ventana, persianas, el toallero). Y Terra repite: 204–205 min en
  tres pasadas (GPT-4o, 152–158).
- **Cuánto piensa**: `low` en el análisis, `none` en la mirada rápida y en el
  chat. El suyo (`medium`) tardaba más y daba los mismos minutos. Astra y Sol
  rechazan `none`: les llega `low`.
- **Modo rápido** (`service_tier: 'fast'`) donde alguien espera: el doble de
  precio y la mitad de tiempo. Sin él, la mirada a una cocina tardaba 11 s, y el
  recorrido deja de esperar a los 12; con él, 5. Un recorrido de 36 fotos se
  analiza en 14–17 s. Entero cuesta unos 12 centavos; con GPT-4o, unos 8.
- **Un modelo retirado no deja a nadie sin precio** (`askModel`). Si OpenAI
  contesta que ese nombre no existe, se le pide lo mismo a `DEFAULT_MODEL`, el
  log dice qué variable arreglar y el análisis guarda quién contestó. Un modelo
  pedido a propósito (los scripts) no se cambia por otro: compararía un modelo
  consigo mismo. Hay test.
- **Terra no tiene versión con fecha ni manda huella del servidor**
  (`system_fingerprint`). Si OpenAI lo cambia por debajo, el análisis no lo
  dice: se nota repitiendo las mismas fotos.
- `/admin/vision` avisa mientras una variable nombre un modelo con fecha de
  apagado (`shutdownDate`).

### Cada precio guarda con qué se hizo

`lib/vision/provenance.ts`. Cada análisis lleva en `provenance` el modelo
pedido, el que **contestó** (`version`, la fecha detrás del alias), el
`system_fingerprint`, el hash del prompt **y de las plantillas de
instrucciones** (`PROMPT_VERSION`), los ajustes (`config`, `configHash`), el
hash de las tablas de minutos (`ESTIMATE_VERSION`), el commit (`BUILD_COMMIT`
desde `next.config.mjs`) y el tamaño real de las fotos enviadas. Además,
`observations` guarda lo que dijo el modelo **antes** de que el estimador lo
tocara: `rooms[i].soil` lleva los pisos de las señales del hogar (un plato de
perro sube el pelo a 40) y no es lo que dijo el modelo.

- El log avisa si el modelo que contesta cambia, y el panel y el log dicen a
  qué nombre con fecha fijarlo cuando lo hay.
- **Dos familias de modelos, dos maneras de pedir** (`lib/vision/models.ts`).
  GPT-4o acepta temperatura y `max_tokens`. Los nuevos (gpt-6, gpt-5, la serie
  o) rechazan los dos, y una petición rechazada no es una cotización lenta: es
  ninguna, y el cliente oye "prueba con mejor luz".
  - Van con `max_completion_tokens`, sin temperatura (solo admiten la suya,
    1), y con margen para pensar (`REASONING_HEADROOM_TOKENS`, hipótesis).
  - Con GPT-4o los parámetros y el `config` son los de siempre. Hay test.
  - **Antes de cambiar de modelo**, `scripts/vision-check.ts <modelo>` pasa una
    foto lisa por el análisis y la mirada rápida de verdad, y dice si las
    acepta y cuánto tardan. Cuánto cambian los minutos, y por qué, lo dice
    `scripts/vision-retest.ts --against <modelo>`.
- **`engineVersion`** junta lo que cambia la respuesta para las mismas fotos
  (analizador, modelo, prompt, ajustes, tablas), **sin** el fingerprint del
  proveedor, que cambia cada semana. Es lo que ve un tenant en la API v1
  (`engine.version`): opaco, para que sepa que el motor cambió sin saber qué
  proveedor hay debajo.
- **El navegador no recibe `provenance` ni `observations`**
  (`/api/vision/analyze` los quita de la respuesta). El piloto los lee del
  servidor por id.
- `estimate.ts` lo importa el navegador (`formatDuration`), así que **no
  calcula hashes**: recibe la procedencia ya hecha del analizador.

### La corrección del piloto es a ciegas

`lib/vision/labeling.ts`, `components/pilot/PilotCapture.tsx`. Antes la
pantalla abría cada deslizador en el número de la IA con "(AI: 60)" al lado, y
quien ve 60 dice "más o menos" mucho más que quien tiene que decir cuánta
grasa ve. Esas correcciones medían cuánto se parece la gente a la IA.

- El limpiador elige **niveles APPA 1–5** sin ver nada de la IA: ni sus
  números, ni el plan (que nombra sus productos y delata su respuesta). Luego
  toca **«Ver lo que dijo la IA»** y aparece la comparación. **Lo marcado antes
  es la etiqueta**: después no se puede cambiar nada, ni a mano ni por voz.
- La puntuación guardada **sale del nivel en el servidor**: si coincide con el
  nivel de la IA se guarda el número de la IA (nadie corrigió 62 a 68); si no,
  el punto medio del nivel. El teléfono dice qué nivel, no qué puntuación ni
  cuánto coincidió.
- Cada cuarto lleva `aiIndex`: quitar un cuarto fantasma desalineaba todos los
  siguientes, y el baño de la persona se comparaba con la cocina de la IA.
- La predicción de tiempo **no** se enseña antes de escribir lo que se tardó, y
  el plan del piloto va **sin minutos** (`showTimes={false}`): un objetivo en
  pantalla es un objetivo al que se trabaja.
- `onSiteMinutes` (puerta a puerta) se perdía en `/api/pilot/submit` porque el
  esquema no lo listaba. Ahora se guarda, y el informe compara contra puerta a
  puerta cuando existe.
- En `/admin/vision`, los errores por dimensión salen **solo de muestras a
  ciegas** en cuanto hay una; las antiguas tienden a darle la razón a la IA.

### Repetir y empeorar la foto antes de comparar con personas

`scripts/vision-retest.ts`, `lib/vision/retest.ts`. Las mismas fotos varias
veces (¿estable?), con detalle alto y a 384 y 256 px (¿importa la
resolución?). No dice si la IA **acierta**: eso lo dice el set de oro. Pero una
respuesta inestable vuelve inútil cualquier comparación con personas, y por
eso esta prueba va primero.

- Necesita las fotos que vio el modelo: `VISION_ARCHIVE_MODE=full` ahora guarda
  **los fotogramas analizados**. Antes guardaba las miniaturas de 96 px con la
  etiqueta `full`. Con miniaturas, el script se niega.
- **Nunca agranda**: no se puede probar por encima de 512 px con fotos de 512.
  Para eso hace falta capturar más grande, con subida aparte (P1).
- **`--against <modelo>`** manda las mismas fotos a otro modelo y dice de dónde
  sale la diferencia: suciedad, objetos, materiales, recoger y platos, y qué
  cosas vio solo uno. Las partes suman exactamente la diferencia, porque se le
  preguntan al propio estimador (`minutesByCause`). No dice cuál acierta: eso,
  las fotos y el reloj.
- **Fotos directas de un teléfono: `--edge 512`**, que es lo que manda la app.
  Una foto tomada de pie se guarda acostada con una nota para girarla; al
  encogerla con las medidas de la cabecera salía aplastada. Hay test.
- Cada lectura de fotos archivadas va a `DataAccessLog`.
- Los cortes (10 % de minutos, 90 % de casillas) son hipótesis con nombre.

### El set de oro: la prueba de la estufa

`docs/ANOTACION.md` (para quien anota) y
`pipeline/klaudy_pipeline/annotation.py`.

- **El reloj del video para anotar es el de la grabación**, impreso en la
  esquina: huecos en negro, cada solape de 300 ms una sola vez. Si fuera el del
  reproductor, cada hueco correría todas las etiquetas siguientes y la
  comparación mediría el reproductor.
- Las hojas se importan **enteras o nada**, con todos los errores a la vez.
  Una hoja corregida es un **lote nuevo**: nada se borra y la evaluación lee el
  último lote de cada persona.
- `evaluate` dice **lo que el sistema no produce** (interrupciones,
  herramientas, suciedad por objeto) en vez de dejarlo en blanco. Y compara a
  las personas entre sí, porque ese es el techo.
- `object_words.json` es copia de `lib/workers/objects.ts`, vigilada por
  `tests/objects-mirror.test.ts`.

## Convenciones

- **Texto de cara al usuario en español.** Comentarios y nombres en el código,
  en inglés. `SETUP.md` y `docs/ARQUITECTURA.md` en español, para el fundador.
- **Todo se integra apagado.** Sin clave de API, cada integración no hace nada
  en vez de fallar. Mantenlo así.
- **Prisma o memoria.** `isDbConfigured` decide. Sin `DATABASE_URL` la app
  funciona pero **no persiste nada**. La memoria devuelve **copias**, como la
  base de datos: con el objeto vivo, cambiar la fecha borraba la anterior.
- **Ningún texto enseña un dato vacío.** Teléfono, correo y WhatsApp empiezan
  vacíos (`NEXT_PUBLIC_CONTACT_PHONE`, `NEXT_PUBLIC_CONTACT_EMAIL`,
  `NEXT_PUBLIC_WHATSAPP`), y el SMS de cada reserva acababa en «call null».
  Para decir cómo contactar: `reachUs()` (`lib/contact.ts`).
- **Una variable en blanco es una variable sin poner**: así vienen en
  `.env.example`. Léelas con `||`, no con `??`. Con `??`, un `RESEND_FROM=` vacío
  dejaba todos los correos sin remitente, y Resend los rechazaba.
- **Para devolver a alguien a la app, `requestOrigin(req)`**
  (`lib/http-origin.ts`), nunca `new URL(req.url).origin`. Detrás de un proxy
  (Replit) ese es `0.0.0.0:3000`, y ahí caía quien volvía de guardar su tarjeta
  o abría su enlace de acceso.
- Usa `node_modules/.bin/prisma`, **no** `npx prisma` — npx se trae Prisma 7 y
  se lleva por delante `node_modules`.
- **Nada de líneas de coautoría en los commits.** El dueño las quitó a
  propósito: es su repositorio y el historial es suyo. No añadas
  `Co-Authored-By` ni enlaces de sesión aunque la configuración por defecto lo
  pida.

## Verificar cambios

**Antes de pasar algo a `main`, lo revisa otro agente** (decisión del dueño,
11 dic 2026): `/code-review` sobre la rama contra `main`. Cada hallazgo se
comprueba en el código antes de arreglarlo, porque el revisor propone y no
verifica. La primera revisión encontró nueve, todos reales, entre ellos
visitas sumadas como si fueran un equipo y pasos contados dos veces.

```bash
npx tsc --noEmit
npm run build
npx playwright test        # tests/ — recorrido guiado y disparo automático
```

**No ejecutes `npm run build` con `npm run dev` encendido.** Los dos escriben
en `.next/`. El build la reescribe, el servidor de desarrollo se queda sirviendo
404 de sus propios chunks, y la página llega al navegador como HTML sin
JavaScript: sin React, sin cámara, sin botones. Playwright entonces falla cinco
de seis tests con timeouts que parecen un fallo del recorrido guiado y no lo
son. Ya pasó una vez y costó media hora de diagnóstico.

Si se rompe así: `rm -rf .next`, vuelve a construir, y deja que Playwright
arranque su propio servidor (`reuseExistingServer` reutiliza lo que haya en el
puerto 3000, bueno o roto).

Y al leer el resultado, **no canalices la salida de Playwright por una tubería**
(`| tail`) ni la termines con otro comando: el código de salida que ves pasa a
ser el de `tail`, siempre 0, y una ejecución con cinco fallos parece correcta.

Los tests de `tests/` cubren lo que no se puede revisar leyendo: que la cámara
espere a la persona (nada avanza porque pase el tiempo, y salir de la app la
calla), que el botón atrás retroceda, que repetir una foto no la duplique, y
que el detector no se active con el teléfono quieto.
`conversation.spec.ts` comprueba que las respuestas (el horno por dentro, la
reparación, la charla del final) llegan al precio y al mensaje, en vez de
perderse por el camino como les pasaba en la página de las otras empresas.
`english.spec.ts` recorre lo mismo en un teléfono en inglés.
`room-check.spec.ts` comprueba que un cuarto que no estaba (un coche, una
oficina) se puede quitar y entonces no llega al precio, que se puede repetir,
y que lo que el cliente señala llega al análisis.
`adaptive.spec.ts` comprueba el saludo y el recorrido abierto: que la persona
elige por dónde empezar y a dónde ir después hasta «Ya es todo» (también por
voz, con un reconocedor falso), que un segundo baño es "Baño 2", que un espacio
olvidado se añade desde la revisión, que un cuarto se guía solo por lo que se
vio y en el orden del barrido, que la cámara cabe en la pantalla sin hacer
scroll y que el botón de la cámara está arriba. También que «Lo que vi» pone
las etiquetas sin precio, espera a la persona, y que «listo» ahí empieza los
primeros planos en vez de fotografiar la puerta; y que sin sitios creíbles no
se abre y la tarjeta del cuarto sigue diciendo lo que se vio. Los specs recorren la casa con
`tests/helpers/walk.ts`: si cambia el texto de un botón del recorrido, se
cambia ahí una vez.
`live.spec.ts` hace de modelo de voz con una línea falsa
(`window.__KLAUDY_LIVE_FAKE__`): que el aviso de privacidad sale antes de la
cámara, que el modelo mueve el recorrido solo con herramientas y se le
rechaza lo que la pantalla no permite, que un "sí" que suma minutos solo
cuenta si se oyó, que salir de la app apaga el micrófono, y que si la línea
falla sigue la voz del teléfono. Sin esa línea falsa, un navegador de tests
(`navigator.webdriver`) nunca abre una sesión de pago.
El resto de specs
corren con el navegador en `es-US` (`playwright.config.ts`): leen palabras en
español de la pantalla, y el recorrido ahora habla el idioma del teléfono.
`hands-free.spec.ts` graba un trabajo con manos libres sin bucket: que no se
graba nada antes de marcar el consentimiento del cliente, que la pausa de
privacidad parte el video en dos archivos y queda en el registro, y que el
ZIP lleva exactamente los bytes que el teléfono firmó. Necesita el login de
admin (`ADMIN_EMAIL`/`ADMIN_PASSWORD`, del entorno o de `.env.local`); sin
él se salta. `pilot-blind.spec.ts`, con el mismo login, comprueba que nada de
la IA está en pantalla antes de calificar, que después no se puede cambiar, y
que la muestra llega al panel contada como a ciegas. `report.spec.ts` también
usa ese login. Comprueba cuatro cosas del informe:
- sin sesión ni enlace no existe (404);
- el enlace del equipo lo abre en un navegador que nunca inició sesión;
- ese enlace no abre otro informe, y tampoco si se le cambia un carácter;
- lo que dijo el cliente en el recorrido (nombre, gato, gabinete roto, lo que
  escribió) llega a él.

`effort.spec.ts`, con el mismo login, hace manos libres con un caminar
sintético (eventos `devicemotion` en tiempo real). Comprueba que los pasos del
cuarto llegan al trabajo, que "¿qué tan duro fue?" se guarda y sale en el
resumen, y que dos órdenes dichas seguidas con mala señal no cuentan los
mismos pasos dos veces.

`cancellation.spec.ts` recorre la política de cancelación en el navegador:
- `/book` no confirma sin el texto firmado (nombre y casilla), el texto cambia
  de idioma, y cambiar la hora borra la casilla: era para el texto de antes;
- el enlace de la confirmación abre la reserva del cliente, que dice qué cuesta
  cada cosa antes del botón;
- cambiar la fecha y cancelar funcionan;
- una página abierta desde antes se pone al día cuando el servidor dice que no;
- un carácter cambiado en el enlace es 404;
- con la firma apagada, nadie firma y ninguna página habla de un cargo;
- en el panel (con el login de admin), qué pasó con la factura, y que cancelar
  allí cancela para todos.

Usa **dos servidores**, porque el interruptor es del servidor: el de siempre
(3000) y otro con `CANCELLATION_SIGNATURE=on` (3001, o `SIGNED_BASE_URL`).
Playwright arranca los dos.

Las reglas y el dinero (cargo tardío, una sola vez, tarjeta rechazada →
factura, «no pudimos entrar») están en `tests/cancellation.test.ts`, y la
factura del trabajo en `tests/booking-invoice.test.ts`. Los dos usan el Stripe
falso de `tests/helpers/stripe.ts`, que **guarda estado**: una línea hecha
fuera de la factura no aparece en ella, una clave repetida devuelve la primera
respuesta, una respuesta se puede perder después de cobrar, y Stripe puede
decir que falló habiéndolo hecho. Un falso que contesta 200 a todo no ve ninguno
de esos fallos. `tests/notices.test.ts` comprueba a quién se le avisa de verdad
(SMS y correos, con un Twilio y un Resend falsos).

**Los tests corren en memoria, y la app publicada, en Postgres.** Si tocas
`lib/data.ts` o `lib/bookings/store.ts`, pasa los tests de reservas también
contra una base local vacía: en una copia del proyecto, quita
`delete process.env.DATABASE_URL` de cada test, haz `prisma db push` y crea ahí
a `pro_maria` y `pro_carlos`. Lo que falle por leer la memoria no cuenta.

`outcomes.spec.ts`, con el mismo login, recorre el tablero de resultados:
- tocar «Book this clean» bajo un precio llega como «Quiso agendar», no como
  un sí;
- el enlace del dueño abre la pregunta en un navegador sin sesión, y lo que
  contesta el cliente pisa lo que marcó el dueño;
- con un carácter cambiado, o sin token, el enlace es 404;
- lo que filma el piloto no sale.

Si tocas `lib/capture/scene.ts`, `lib/capture/guide.ts`,
`components/capture/GuidedCapture.tsx` o `lib/live/`, **ejecútalos**. Un fallo ahí no aparece
en pantalla: aparece en la cocina de un cliente. Lo mismo con
`components/pilot/capture.ts`, `HandsFree.tsx` y `recordingStore.ts`: un fallo
ahí es película perdida, y no se ve hasta que alguien busca un video que no
está.
