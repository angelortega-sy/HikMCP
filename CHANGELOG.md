# Changelog — HikMCP

Formato: `añadido / cambiado / arreglado / seguridad` por versión.
Versiones: un solo número para todo el monorepo.

## [1.0.0] — 2026-09-30

Primera versión ofrecible a clientes.

### Añadido

- 3 servidores MCP: `hikcentral-mcp` (25 tools), `hikdevice-mcp` (14 tools),
  `hikpartnerpro-mcp` (8 tools).
- `pnpm selfcheck`: autodiagnóstico de instalación (16 checks, sin secretos).
- `pnpm verify-registration`: verifica tools declaradas vs registradas por stdio.
- `docs/CONEXION-CLIENTES.md`: cableado OpenCode + Claude Desktop.
- Licencia Apache-2.0, `SECURITY.md`, `CONTRIBUTING.md`.

### Verificado en vivo

- HikCentral Professional V3.1.0.0: 18/19 lecturas OK, 16 cámaras (1 online).
- NVR por ISAPI: disco local, 53 event types, Arming Mode funcional.
- HPP cloud: 2 sitios, firmware y estado de actualización reales.
