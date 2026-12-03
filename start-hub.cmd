@echo off
set PATH=C:\Users\Admin\AppData\Local\node24\node-v24.23.0-win-x64;%PATH%
node --disable-warning=ExperimentalWarning "C:\Users\Admin\.agent-autoloop\app\bin\agent-autoloop.ts" %*
