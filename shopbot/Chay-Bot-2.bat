@echo off
chcp 65001 >nul
cd /d "%~dp0"
title ShopBot 2
set PORT=5181
set SHOP_DATA_DIR=%~dp0data2
where node >nul 2>nul || (echo Chua cai Node.js. Tai tai https://nodejs.org roi chay lai. & pause & exit /b)
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:5181"
:loop
node server.js
if %errorlevel%==2 (pause & exit /b)
echo Bot da dung. Tu chay lai sau 5 giay (dong cua so nay de tat han)...
timeout /t 5 /nobreak >nul
goto loop
