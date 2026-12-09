@echo off
rem Daily job search, run by Windows Task Scheduler ("job-apply daily search").
rem It only finds new jobs; it never applies or submits anything. Output goes to data\daily-search.log.
cd /d "%~dp0"
echo ===== %date% %time% ===== >> data\daily-search.log
"C:\Program Files\nodejs\node.exe" src\cli.js discover >> data\daily-search.log 2>&1
"C:\Program Files\nodejs\node.exe" src\cli.js search >> data\daily-search.log 2>&1
