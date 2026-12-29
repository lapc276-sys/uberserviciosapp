# Anotación: el set de oro (la prueba de la estufa)

Una persona limpia una estufa durante 12 minutos. El sistema tiene que poder
decir cuándo empezó, cuándo terminó, qué limpió, con qué, cuántas veces paró,
qué tan sucia estaba y cuánto tiempo trabajó de verdad. Y eso hay que
compararlo con lo que anota una persona viendo el mismo video.

**Sin esa comparación lo que hay es una demostración, no una medición.** Este
documento es para quien anota. Explica qué se escribe, cómo y por qué, y los
cuatro comandos que convierten las hojas en una cifra.

---

## Qué hace falta

- **Grabaciones de manos libres** de trabajos reales, con los dos
  consentimientos (limpiador y cliente) y ya validadas por el pipeline
  (`docs/DATOS.md`).
- **Dos anotadores por grabación**, que trabajen sin ver la hoja del otro.
- Una hoja por anotador, hecha a partir de `docs/anotacion-plantilla.csv`.
  Sirven Google Sheets o Excel; se exporta como CSV.
- Un reproductor que avance **cuadro a cuadro**: VLC (tecla `E`) o mpv
  (tecla `.`).

---

## Paso 1 — El video para anotar

```bash
pipeline/.venv/bin/python -m klaudy_pipeline annotation-video REC_ID --from 10:00 --to 25:00 --out estufa.mp4
```

Sale un MP4 con **el reloj de la grabación impreso en la esquina** (horas,
minutos, segundos y milésimas). Ese número es el que se escribe en la hoja,
no el del reproductor. La grabación está hecha de trozos de 30 segundos que se
pisan un poco, y puede tener huecos. El video para anotar ya junta los trozos
y rellena los huecos, así que el reloj de la esquina coincide siempre con el
de la base de datos.

- **Negro con «SIN VIDEO»**: ahí no hay grabación. No se anota.
- **Negro con «PAUSA DE PRIVACIDAD»**: el limpiador pausó a propósito. No se
  anota.
- `--from` y `--to` cortan una ventana (la cocina, el baño). Un día entero son
  horas de video: es mejor anotar por partes.

Cada video generado queda registrado en `DataAccessLog`: son imágenes de
dentro de la casa de alguien.

---

## Paso 2 — Anotar: una fila por tarea

Una **tarea** es limpiar un objeto o una superficie de principio a fin: la
estufa, el horno, el inodoro. Si el limpiador deja la estufa, hace otra cosa
tres minutos y vuelve, son **dos filas**.

| Columna | Qué va | Ejemplo |
|---|---|---|
| `grabacion` | El id de la grabación | `rec_7f3a…` |
| `anotador` | Quién anota (siempre el mismo nombre) | `ana` |
| `tarea` | Opcional, en palabras | `limpiar estufa` |
| `objeto` | Qué se limpió (lista abajo) | `estufa` |
| `cuarto` | Opcional | `kitchen-1` |
| `inicio` | Hora de la esquina, primer contacto | `1:00.0` |
| `fin` | Hora de la esquina, última pasada | `13:00.5` |
| `interrupciones` | Paradas de 5 s o más, `inicio-fin`, separadas con `;` | `3:00-3:30; 7:10-7:25` |
| `esperas` | Esperando a que actúe un producto | `5:00-6:00` |
| `herramientas` | Lo que toca el objeto, separado con comas | `esponja, desengrasante` |
| `nivel_antes` | Suciedad del objeto ANTES de empezar, 1 a 5. El desgaste no cuenta (abajo) | `4` |
| `notas` | Lo que no cabe arriba | `grasa vieja en las perillas` |

### Nivel de suciedad
Califica solo lo que una limpieza quitaría. El desgaste no es suciedad: metal
quemado por el calor, rayones, acabados amarillentos o saltados, juntas
desiguales. Tampoco los reflejos ni las sombras. Es la misma regla que se le da
a la IA (`WEAR_RULE` en `lib/vision/appa.ts`): si cada uno midiera con la suya,
la comparación mediría las reglas y no la vista.

### Inicio
El **primer contacto con intención de limpiar**: el producto cae sobre el
objeto, o el trapo o la esponja lo tocan. No cuenta caminar hacia él ni agarrar
la botella.

### Fin
La **última pasada** sobre el objeto. Si vuelve antes de 10 segundos, sigue
siendo la misma tarea.

### Interrupciones
Momentos de **5 segundos o más** dentro de la tarea en que nadie trabaja en el
objeto: el teléfono, hablar, ir a buscar algo, limpiar otra cosa un momento.

### Esperas
Momentos en que el producto está actuando y la persona espera o hace otra cosa
por eso. Van separadas de las interrupciones porque el plan del equipo las
provoca a propósito (se rocía primero y se limpia después).

### Tiempo activo
No se escribe: se calcula como fin − inicio − interrupciones − esperas.

### Nivel antes (1 a 5)
Se juzga **el objeto, no el cuarto**, con las mismas palabras que usa la app.
Se mira en los primeros segundos del objeto en el video:

| Nivel | Qué se ve |
|---|---|
| 1 | Superficies brillantes y sin polvo. Ni marcas, ni vetas, ni huellas. |
| 2 | Limpio a simple vista. Polvo solo en rincones. Alguna marca leve. |
| 3 | Polvo visible en superficies y bordes. Marcas en cristales y grifería. |
| 4 | Superficies apagadas y sucias. Grasa o mugre en capas. Manchas que hay que restregar. |
| 5 | Acumulación fuerte, olor, moho o plaga. Varias pasadas, no una limpieza. |

### Objetos
Se aceptan las mismas palabras que entiende el cronómetro por voz. En la
cocina: estufa, horno, campana, nevera, congelador, microondas, lavavajillas,
fregadero, encimera, salpicadero, gabinetes, placa, y **platos** (lavarlos a
mano, toda la tanda). En el baño: inodoro o
poceta, ducha, bañera o tina, mampara, espejo, lavamanos. En cualquier cuarto:
ventana, cama, sofá, zócalos, ventilador, lavadora, secadora. También sirve el
nombre del catálogo en inglés (`stove`, `range hood`…). La lista completa está
en `lib/workers/objects.ts`.

Lo que no está en la lista (el **piso**, las paredes) también se anota. El
sistema no lo cronometra como objeto, porque va dentro del tiempo base del
cuarto, y el informe lo dirá en vez de esconderlo.

### La nevera: cuántas cosas había dentro

En la fila de la nevera, escribe en `notas` cuántas cosas había **antes de
empezar**, así: `estantes 4/6/3, puerta 5`. Se compara con lo que contó la
IA en la foto de la nevera abierta (sale en `/admin/timings`), así que se
cuenta con la misma regla que ella:

- Una cosa es lo que hay que sacar a mano para limpiar el estante: una
  botella, un frasco, un cartón, una lata, una caja, una bolsa, un recipiente
  o un alimento suelto. Un paquete cerrado cuenta como uno.
- Los estantes van de arriba abajo, un número por estante, y 0 si está vacío.
- Los cajones y el congelador no se cuentan.
- `puerta` es todo lo que hay en los estantes de la puerta, junto.

También vale contarlo en persona mientras se vacía la nevera.

### Los platos: cuántas piezas había

En la fila de los platos (`objeto`: `platos`), escribe en `notas` cuántas
piezas había **antes de empezar**, así: `piezas 34`. Se compara con lo que
contó la IA en la foto del fregadero (sale en `/admin/timings`, con los
segundos por pieza), así que se cuenta con la misma regla que ella:

- Una pieza es **lo que se lava por separado**: un plato, un vaso, una taza,
  un tazón, una olla, una sartén, una tapa, un cubierto o un utensilio.
- La tapa de un termo y la válvula que sale de esa tapa son **dos piezas**.
  Un pitillo (pajita) es otra.
- No se cuenta lo que ya está limpio en el escurridor, ni lo que hay dentro
  del lavavajillas.
- Las piezas de abajo de la pila **sí** se cuentan, aunque no salieran en la
  foto: la IA solo puede contar las que ve, y justo esa diferencia es la que
  se quiere medir.

Lo más fácil es contarlas en persona, al secarlas o al guardarlas. Si además
se quiere saber cuánto lleva cada tipo de pieza, se lavan por tandas (los
vasos, luego los platos, luego las ollas) y se escribe una fila por tanda,
con su número: `piezas 12 (vasos)`.

---

## Reglas para que dos personas se puedan comparar

1. **Cada anotador trabaja solo.** No ve la hoja del otro, ni las marcas de voz
   del limpiador, ni nada de lo que dijo la IA. El video para anotar no las
   muestra a propósito.
2. **La hora se copia de la esquina**, con décimas. Para fijar un inicio,
   cuadro a cuadro.
3. **Ante la duda entre dos momentos, el primero**, y se explica en notas.
4. Tolerancias con las que se considera que dos anotaciones coinciden:
   **±2 s** en inicio y fin, **±10 %** en tiempo activo, nivel de suciedad
   **igual o a uno**.

Cuando dos personas no coinciden dentro de esas tolerancias, decide una
tercera (o las dos juntas viendo el video). Esa hoja se importa con el
anotador `consenso`.

---

## Paso 3 — Importar la hoja

```bash
pipeline/.venv/bin/python -m klaudy_pipeline import-annotations hoja-ana.csv --annotator ana
```

- Si algo está mal, **no se importa nada** y salen todos los errores con su
  número de fila, para corregirlos de una vez.
- Importar dos veces la misma hoja no duplica nada.
- Una hoja corregida entra como un **lote nuevo**. El anterior se queda en la
  base, porque nada se borra, y la evaluación usa el último lote de cada
  persona.
- Sirven CSV separados por comas (Google Sheets) o por punto y coma (Excel en
  español), y decimales con coma.

---

## Paso 4 — Evaluar

```bash
pipeline/.venv/bin/python -m klaudy_pipeline evaluate            # todas las grabaciones anotadas
pipeline/.venv/bin/python -m klaudy_pipeline evaluate REC_ID     # una sola
```

El resumen tiene tres partes:

- **Entre personas.** Cuántos inicios y finales coinciden a ±2 s y cuánto
  coincide la suciedad. Es **el techo**: el sistema no puede coincidir con una
  persona más de lo que dos personas coinciden entre sí. Si las personas no
  llegan, lo que falla es esta guía, no el sistema.
- **Sistema contra personas.** Qué parte de las tareas encontró (por las
  marcas de voz), cuántas con inicio y fin a ±2 s, y el tiempo activo según el
  sensor del pecho contra el de la persona.
- **Sin validar porque el sistema no lo produce todavía.** Hoy son las
  interrupciones, las herramientas y la suciedad por objeto. Se dice
  explícitamente porque un sistema que no mide algo no está validado en eso,
  por bien que salga el resto.

El informe completo (JSON) queda en `derived/evaluations/` del almacenamiento.

### Cuándo es una medición

Propuesta para discutir, igual que todas las cifras del motor (son
hipótesis): el sistema encuentra al menos el **90 %** de las tareas, al menos
el **80 %** de las encontradas tiene inicio y fin a ±2 s, y el tiempo activo
cae a ±10 % en al menos el **80 %**. Además, las personas entre sí llegan al
**90 %** a ±2 s.

---

## Cuánto cuesta

Una hora de video lleva varias horas de persona (entre 3 y 5 al principio),
así que conviene empezar con ventanas: la cocina y el baño de **10 trabajos
reales**, con dos anotadores cada uno. Las marcas de voz del limpiador
ayudan a encontrar las tareas rápido, **pero no se le enseñan al anotador**:
si las ve, copia el sistema en vez de medirlo.
