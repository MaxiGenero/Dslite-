# Propuesta: orden, funciones nuevas y estilo Rob Run

Maxi: usando DSlite (v0.8.9) anoté cosas que se podrían mejorar y armé cómo podría quedar. **Esto es solo una propuesta:** esta rama no cambia código, solo suma este documento y las capturas. Vos elegís qué entra y qué no.

Lienzo con todas las pantallas (algunas se pueden tocar: pestañas, permisos, "Ver transmisión"): https://claude.ai/artifact/QaKoPfHj8iJY18mqXaWDnr

## Los 8 puntos

| # | Qué noté | Qué propongo |
|---|---|---|
| 1 | **Amigos** existe, pero está escondido en un ícono chico del costado. Solo se agrega gente con clic derecho, no hay chat de texto entre amigos y no se ve quién está conectado. | Un **Inicio** en el logo: pestañas En línea, Todos, Pendientes y Agregar por usuario, mensajes directos, y quién está en qué sala. |
| 2 | **Permisos:** hay 3 roles fijos (Propietario, Admin, Miembro) y el Yell por persona. Los admins pueden mover, silenciar y echar. | **Roles a medida** (por ejemplo, Moderador), con permisos de a uno: canales, borrar o fijar mensajes, banear, hablar, compartir pantalla. También **canales privados**. |
| 3 | **Cosas cortadas y desordenadas:** el borde del canal activo y los teléfonos de Miembros se cortan, hay íconos con emoji, la hora sale como "05:17 p. m.", "Abandonar" está arriba de todo y el contador 0/2000 aparece siempre. | Íconos de línea, todo dentro de su caja, hora "17:17" con "Hoy"/"Ayer", "Abandonar" dentro del menú del servidor y el contador recién cerca del límite. |
| 4 | **Funciones de Discord** que conviene sumar sin hacerlo pesado. | Livianas: responder, @menciones, fijados, buscar, chat directo, estados, links de invitación, modo lento. Pesadas, por ahora no: cámara, archivos, vista previa de links, hilos y bots. |
| 5 | **Ruido de fondo sin saber de quién.** La supresión de ruido ya está activada, pero el aro de "está hablando" solo se prende con sonido fuerte. Un ruido bajo y constante se escucha y no marca a nadie. | Aro y etiqueta ámbar para **quien hace ruido**, "Silenciar para mí", **sensibilidad del micrófono** para no mandar el ruido y un aviso si tu propio micrófono está mandando ruido. |
| 6 | **Sala de voz:** una tarjeta chica en el medio, con mucho vacío alrededor y un texto largo abajo. | Las personas en mosaico al centro, todos los botones en una barra abajo y la explicación detrás de un "?". |
| 7 | **Tema RobRun:** el de hoy (oliva, rojo y hueso) no se parece mucho a los menús del juego. | Colores **medidos de las capturas oficiales del juego**: grafito, lima (casi el verde de tu logo), rosa para avisos y azul para las barras. Letra condensada itálica. |
| 8 | **Compartir pantalla:** quien comparte solo puede empezar o cortar. A los demás el video les llega apenas alguien comparte, aunque no lo miren, y "ocultar" lo sigue descargando. | **Ver transmisión** para entrar, **Pausar para mí**, **Dejar de mirar**. Quien comparte puede pausar, cambiar qué comparte y elegir la calidad. El video les llega solo a quienes miran, así gasta menos. |

## Pantallas

### 1. Sala de voz ordenada
![Sala de voz](capturas/1-sala-de-voz.webp)

### 2. Mirando una pantalla compartida
![Mirando una pantalla](capturas/2-mirando-pantalla.webp)

### 3. Controles de quien comparte
![Controles al compartir](capturas/3-controles-al-compartir.webp)

### 4. Audio y ruido de fondo
![Audio y ruido](capturas/4-audio-y-ruido.webp)

### 5. Canal de texto
![Canal de texto](capturas/5-canal-de-texto.webp)

### 6. Amigos
![Amigos](capturas/6-amigos.webp)

### 7. Roles y permisos
![Roles y permisos](capturas/7-roles-y-permisos.webp)

### 8. Funciones que convienen
![Funciones livianas](capturas/8-funciones-livianas.webp)

### 9. Estilo Rob Run
![Estilo Rob Run](capturas/9-estilo-rob-run.webp)

## Estilo Rob Run, en datos

| Uso | Color |
|---|---|
| Fondo grafito | `#3A3937` |
| Paneles y barras | `#2D2C2C` |
| Pestañas y botones sin elegir | `#1C1C1C` |
| Lo elegido y la acción principal | `#D5FE35` (lima, con letra negra) |
| Avisos y "en vivo" | `#FF0076` (rosa; en fondos con letra blanca, `#E0006A` para que se lea) |
| Barras de nivel | `#00B9FF` (azul) |
| Colores de rol | oro, violeta y verde, como las rarezas del juego |

- **Letras:** títulos y pestañas en **Barlow Condensed** itálica (la del juego no es pública: esta es la más parecida gratis). Textos en **Roboto Condensed**. Se pueden guardar dentro de la app, como hoy Anton, para no depender de internet.
- **Formas:** planas, sin bordes gruesos ni sombras. El título de cada pantalla va gigante y casi transparente de fondo.
- Del juego se toma solo el estilo (colores, letras y formas). No se usan su logo, sus imágenes ni sus nombres. Tu logo y tus otros temas quedan igual.

## Cómo seguimos

1. Mirás la propuesta y me decís qué te copa, qué no y qué cambiarías.
2. Lo que apruebes lo hacemos **por partes, cada una en su propio pull request**: estilo Rob Run, sala de voz y ruido, pantalla compartida, Amigos, Roles. Así cada cambio es chico y fácil de revisar.
3. Nada entra a `main` sin que lo revises.
