@echo off
rem Same as test-local.bat, but your iPad on the same Wi-Fi can open it too.
call "%~dp0test-local.bat" --lan %*
