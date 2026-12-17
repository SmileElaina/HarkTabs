@echo off
rem 备用启动方式：如果双击 .vbs 没反应，就双击这个
if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo 还没安装依赖，请先在这个文件夹里运行 npm install
  pause
  exit /b
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
