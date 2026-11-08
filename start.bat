@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
echo Starting LetItSync on http://localhost:3000
node server.js
pause
