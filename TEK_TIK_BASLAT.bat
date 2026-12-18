@echo off
cd /d "%~dp0"
title SportAnaliz Pro - Tek Tik Baslat
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\tek_tik_baslat.ps1"
