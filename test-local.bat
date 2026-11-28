@echo off
rem Double-click to test on this computer. Add --lan to also test from your iPad.
py -3 "%~dp0test_local.py" %*
if errorlevel 1 pause
