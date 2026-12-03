# Asigna IP fija a los adaptadores USB-LAN que van a los modems.
# Cada adaptador queda 192.168.60.101, .102, ... sin puerta de enlace,
# para que no choquen entre si y para que Internet siga saliendo por la red normal.
#
# Uso (PowerShell como administrador, en esta carpeta):
#   powershell -ExecutionPolicy Bypass -File .\configurar-adaptadores.ps1
#   powershell -ExecutionPolicy Bypass -File .\configurar-adaptadores.ps1 -Revertir
param([switch]$Revertir)

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
          ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  Write-Host "Abre PowerShell como administrador y vuelve a ejecutar este script." -ForegroundColor Yellow
  exit 1
}

$lista = Get-NetAdapter -Physical | Where-Object { $_.MediaType -eq '802.3' } | Sort-Object Name
if (-not $lista) { Write-Host "No hay adaptadores Ethernet."; exit 1 }

Write-Host ""
Write-Host "Adaptadores Ethernet encontrados:" -ForegroundColor Cyan
$i = 1
foreach ($a in $lista) {
  $ip = (Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
         Select-Object -First 1).IPAddress
  "{0,2}) {1,-22} {2,-45} {3,-12} {4}" -f $i, $a.Name, $a.InterfaceDescription, $a.Status, $ip | Write-Host
  $i++
}
Write-Host ""
Write-Host "NO elijas el adaptador que usas para Internet / la red de la oficina." -ForegroundColor Yellow
$resp = Read-Host "Numeros de los adaptadores para modems, separados por coma (ej: 2,3,4)"
$elegidos = @()
foreach ($n in ($resp -split '[,; ]+' | Where-Object { $_ -match '^\d+$' })) {
  $k = [int]$n
  if ($k -ge 1 -and $k -le $lista.Count) { $elegidos += $lista[$k - 1] }
}
if (-not $elegidos) { Write-Host "No elegiste ninguno."; exit 1 }

$oct = 101
foreach ($a in $elegidos) {
  if ($Revertir) {
    Remove-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -Confirm:$false -ErrorAction SilentlyContinue
    Set-NetIPInterface -InterfaceIndex $a.ifIndex -Dhcp Enabled -AutomaticMetric Enabled
    Write-Host ("{0}: vuelve a DHCP" -f $a.Name) -ForegroundColor Green
    continue
  }
  $ip = "192.168.60.$oct"
  Set-NetIPInterface -InterfaceIndex $a.ifIndex -Dhcp Disabled -InterfaceMetric 9000
  Remove-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -Confirm:$false -ErrorAction SilentlyContinue
  Remove-NetRoute -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -DestinationPrefix 0.0.0.0/0 -Confirm:$false -ErrorAction SilentlyContinue
  New-NetIPAddress -InterfaceIndex $a.ifIndex -IPAddress $ip -PrefixLength 24 | Out-Null
  Set-DnsClientServerAddress -InterfaceIndex $a.ifIndex -ResetServerAddresses -ErrorAction SilentlyContinue
  Write-Host ("{0}: {1} (sin puerta de enlace)" -f $a.Name, $ip) -ForegroundColor Green
  $oct++
}
Write-Host ""
Write-Host "Listo. Sugerencia: pega una etiqueta en cada adaptador con su nombre (Ethernet 2, 3...)."
