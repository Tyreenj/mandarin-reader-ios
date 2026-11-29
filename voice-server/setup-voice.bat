@echo off
rem Double-click to install, update or restart the voice server on this computer.
rem Add -KeepAwake to stop Windows sleeping while plugged in (so narration carries on).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-voice.ps1" %*
pause
