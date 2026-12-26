@echo off
rem Starts the Ink sniper dashboard on http://127.0.0.1:3030 (the bot is started from the page)
cd /d "%~dp0"
start "" http://127.0.0.1:3030
npm start
