# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Ambos usos conviven: grupos cerrados de amigos/conocidos que ya se conocen entre sí, y comunidades abiertas que cualquiera puede descubrir y unirse sin invitación. El uso principal es reunirse a hablar por voz, compartir pantalla, jugar y chatear desde la compu (app de escritorio Windows o navegador), con audiencia de raíz gamer/retro en español rioplatense.

## Product Purpose

DSlite es una plataforma de chat estilo Discord — servidores, canales de texto y de voz, mensajes en tiempo real, llamadas directas, pantalla compartida y amigos — en un solo proceso liviano (API + front compilado + WebSocket), desplegable en un servidor propio. Éxito significa que los grupos lo adopten para su uso diario: entrar, ver sus servidores listos, hablar sin cortes y compartir pantalla sin fricción, en equipos modestos.

## Positioning

La combinación que un chat grande no copia tal cual: **ultra liviano y simple** (un proceso Node, ~150 MB de RAM, pensado para PC humildes) con **identidad retro/gamer propia** (temas Winamp clásico y RobRun, logo bocadillo neón) y **servidor propio con datos persistentes** en un volumen del operador, en lugar de quedarse en una plataforma cerrada.

## Operating Context

Se usa en computadoras Windows (app Tauri con bandeja del sistema y atajos globales) y en el navegador. Los usuarios están en Argentina/LatAm, en redes hogareñas variadas (a veces con CGNAT/datos móviles: por eso existen TURN configurable y reintentos de conexión ICE). Las sesiones duran horas (voz/pantalla prolongadas), no visitas cortas.

## Capabilities and Constraints

- Servidores con miembros por rol (Propietario / Administrador / Usuario), servidores públicos descubribles o privados por invitación.
- Chat en tiempo real con edición/borrado, reacciones no incluidas, indicador de escritura y no-leídos; amistades con solicitud/aceptación y panel de amigos.
- Voz WebRTC peer-to-peer en canales y llamadas directas 1:1, push-to-talk, atajos de teclado (también globales en la app), silencio forzado, movida de canal entre roles superiores, y **yell** (gritar a todos los canales) solo con permiso por servidor.
- Pantalla compartida en canales de voz con escenario/foco, ocultar por persona y audio de pestaña del navegador.
- Persistencia: una sola base SQLite en el volumen del servidor; usuarios, servidores, canales, mensajes, íconos y configuraciones sobreviven reinicios y actualizaciones. La base local de desarrollo es separada de la de producción.
- Restablecimiento de contraseña por link al email (1 hora, un solo uso); requiere SMTP configurado en el servidor (pendiente de carga de credenciales en producción al momento de escribir esto).
- Interfaz siempre en español rioplatense; temas Claro, Oscuro, Winamp y RobRun siempre disponibles (compromiso de marca, no se retiran).
- Restricción de performance: nada de efectos pesados; la app debe correr fluida en PC modestas.
- Accesibilidad básica: contraste legible, foco visible y navegación por teclado en lo posible.

## Brand Commitments

- Nombre oficial: **DSlite** (logo actual: bocadillo verde neón con "DS", en `web/public/logo.png` y los íconos de escritorio).
- Identidad retro/gamer: el tema Winamp clásico (LCD verde/metálico) y el tema RobRun (atraco urbano: oliva/asfalto/hueso con rojo sirena) son compromisos permanentes.
- Voz de la interfaz: español rioplatense, trato de "vos", directo y sin corporativismo vacío.

## Evidence on Hand

- Código y documentación en este repositorio: `README.md` (API y front), `DEPLOY.md` (hosting, persistencia y TURN), `DESKTOP.md` (app de Windows y auto-update).
- Sistema de diseño local reutilizado: `web/ds/` (copia vendorizada de `../design-system`: tokens `--ds-*` y componentes) y temas por tokens en `web/src/App.css`.
- Instalador publicado y changelog por releases de GitHub (tags `v0.x`), servidor de producción en Fly.io verificado con smokes locales y contra producción a diario.
- No hay testimonios, métricas de uso ni manual de marca formal: no inventarlos.

## Product Principles

1. **Liviano ante todo:** si un efecto o una librería pone en riesgo correr en una PC humilde, no va.
2. **Identidad propia sin perder claridad:** lo retro/gamer se expresa en temas y detalles, nunca a costa de leer nombres, estados o botones.
3. **Tu servidor, tus datos:** persistencia real y operación simple en un solo proceso; nada de telemetría ni lock-in.
4. **Que se escuche y se vea:** la voz y la pantalla entre redes distintas son la función central; TURN, reintentos y señales de estado son parte del producto, no humo.
5. **Simple para el usuario, honesto en los errores:** mensajes claros en español que digan qué pasó y qué hacer, sin jerga de desarrollo.
