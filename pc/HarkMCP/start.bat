@echo off
chcp 65001 >nul
title Hark MCP
cd /d "%~dp0"
py -u hark_mcp.py
pause
