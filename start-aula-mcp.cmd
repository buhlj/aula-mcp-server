@echo off
rem Starts the Aula MCP server in HTTP mode (settings in .env). Log: data\server.log
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" dist\index.js --http >> data\server.log 2>&1
