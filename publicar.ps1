# Publica una versión nueva de Folia: .\publicar.ps1 1.2.0 "qué cambió"
param([Parameter(Mandatory)][string]$Version, [string]$Mensaje = "Versión $Version")
$sw = Get-Content sw.js -Raw -Encoding UTF8
$sw = $sw -replace "const V = 'folia-[^']*';", "const V = 'folia-$Version';"
Set-Content sw.js $sw -NoNewline -Encoding utf8
Set-Content version.json "{ `"version`": `"$Version`" }" -Encoding utf8
git add -A
git -c user.name=xxvicho9090-sys -c user.email=xxvicho9090@gmail.com commit -m "$Version`: $Mensaje"
git push
Write-Host "Listo. Render la publica en ~1 min y las apps instaladas se actualizan solas."
