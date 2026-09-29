# hikcentral-mcp (v1: 6 tools, stdio)

## OpenCode (`opencode.json`)
{ "mcp": { "hikcentral": { "type": "local", "command": ["node", "servers/hikcentral-mcp/dist/index.js"], "environment": { "HIKCENTRAL_HOST": "...", "HIKCENTRAL_APPKEY": "...", "HIKCENTRAL_APPSECRET": "...", "HIKCENTRAL_USERID": "..." } } } }

## Claude Desktop (`claude_desktop_config.json`, Windows)
{ "mcpServers": { "hikcentral": { "command": "node", "args": ["C:\\Users\\angel\\Documents\\HikMCP\\servers\\hikcentral-mcp\\dist\\index.js"], "env": { "HIKCENTRAL_HOST": "...", "HIKCENTRAL_APPKEY": "...", "HIKCENTRAL_APPSECRET": "...", "HIKCENTRAL_USERID": "..." } } } }

## Live check (Gateway demo, .env local nunca commiteado)
1. `pnpm --filter @hikmcp/hikcentral-mcp build`
2. `hc_version` → debe devolver la versión de la plataforma.
3. `hc_camera_list` pageSize 5 → lista recortada y redactada.
4. `hc_ptz_control` con `dry_run:true` → sin tráfico; luego real con `confirmed:true`.
