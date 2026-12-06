# Peko

Aplicación minimalista de videollamada y pantalla compartida en tiempo real (WebRTC P2P con PeerJS + Next.js + Bootstrap Icons), optimizada para escritorio y dispositivos móviles.

## Características

- **Entrada directa:** Nombre opcional (asigna `anonimoXX` automáticamente si se deja vacío), creación de mesa (`Crear mesa`) y acceso por código (`# Mesa`) con validación en tiempo real.
- **Foto de perfil opcional:** Modal de recorte cuadrado con zoom y arrastre libre.
- **Llamada y Pantalla Compartida (1080p / 60fps + audio):** Menú retráctil en el borde superior derecho, indicadores de voz activos, iconos inferiores bajo demanda e intercambio de cámaras/pantalla con un clic o toque.
- **Diseño Responsive:** Adaptado para PC, celular vertical (zoom con dos dedos y cámaras sin cubrir la pantalla) y celular horizontal / pantalla completa (cámaras flotantes movibles por esquinas u ocultables).

## Desarrollo local

```bash
npm install
npm run dev
```
