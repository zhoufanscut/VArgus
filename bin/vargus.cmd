@echo off
setlocal
set "VARGUS_CLI_MAIN=1"
if not defined NODE_COMPILE_CACHE if defined TEMP set "NODE_COMPILE_CACHE=%TEMP%\vargus-node-cache"
node "%~dp0..\src\cli.ts" %*
exit /b %errorlevel%
