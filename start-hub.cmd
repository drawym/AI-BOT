@echo off
rem agent-autoloop hub CLI. Examples: start-hub.cmd status / start-hub.cmd check / start-hub.cmd service install
node --disable-warning=ExperimentalWarning "%USERPROFILE%\.agent-autoloop\app\bin\agent-autoloop.ts" %*
