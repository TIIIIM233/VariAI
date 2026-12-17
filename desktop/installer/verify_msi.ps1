# verify_msi.ps1 - read-only inspection of a built VariAI MSI. Emits one JSON object on stdout.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$MsiPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$bt = [char]96
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.OpenDatabase((Resolve-Path -LiteralPath $MsiPath).Path, 0)

function Exec-View($sql){
  $v = $db.OpenView($sql)
  [void]$v.Execute()
  return $v
}
function Get-Prop($name){
  $sql = 'SELECT ' + $bt + 'Value' + $bt + ' FROM ' + $bt + 'Property' + $bt + ' WHERE ' + $bt + 'Property' + $bt + '=?'
  $v = $db.OpenView($sql)
  $rec = $installer.CreateRecord(1)
  $rec.StringData(1) = $name
  [void]$v.Execute($rec)
  $r = $v.Fetch()
  $val = $null
  if($r){ $val = $r.StringData(1) }
  [void]$v.Close()
  return $val
}
function Get-Count($sql){
  $v = Exec-View $sql
  $n = 0
  while($true){ $r = $v.Fetch(); if(-not $r){ break }; $n++ }
  [void]$v.Close()
  return [int]$n
}
function Get-Dirs {
  $sql = 'SELECT ' + $bt + 'Directory' + $bt + ', ' + $bt + 'Directory_Parent' + $bt + ', ' + $bt + 'DefaultDir' + $bt + ' FROM ' + $bt + 'Directory' + $bt
  $v = Exec-View $sql
  while($true){ $r = $v.Fetch(); if(-not $r){ break }
    [pscustomobject]@{ key=$r.StringData(1); parent=$r.StringData(2); default=$r.StringData(3) }
  }
  [void]$v.Close()
}
function Get-Shortcuts {
  $sql = 'SELECT ' + $bt + 'Directory_' + $bt + ', ' + $bt + 'Name' + $bt + ', ' + $bt + 'Target' + $bt + ', ' + $bt + 'Component_' + $bt + ' FROM ' + $bt + 'Shortcut' + $bt
  $v = Exec-View $sql
  while($true){ $r = $v.Fetch(); if(-not $r){ break }
    [pscustomobject]@{ directory=$r.StringData(1); name=$r.StringData(2); target=$r.StringData(3); component=$r.StringData(4) }
  }
  [void]$v.Close()
}
function Get-Media {
  $sql = 'SELECT ' + $bt + 'DiskId' + $bt + ', ' + $bt + 'LastSequence' + $bt + ', ' + $bt + 'Cabinet' + $bt + ' FROM ' + $bt + 'Media' + $bt
  $v = Exec-View $sql
  while($true){ $r = $v.Fetch(); if(-not $r){ break }
    [pscustomobject]@{ diskId=$r.StringData(1); lastSequence=$r.StringData(2); cabinet=$r.StringData(3) }
  }
  [void]$v.Close()
}
function Test-Table($name){
  try { $v = Exec-View ('SELECT * FROM ' + $bt + $name + $bt); [void]$v.Close(); return $true }
  catch { return $false }
}

$propNames = @('ProductCode','ProductName','ProductVersion','Manufacturer','ProductLanguage','ALLUSERS','MSIINSTALLPERUSER')
$props = [ordered]@{}
foreach($p in $propNames){ $props[$p] = Get-Prop $p }
$template = $null
try { $template = $db.SummaryInformation(0).Property(7) } catch {}

$dirs = @(Get-Dirs)
$shortcuts = @(Get-Shortcuts)
$media = @(Get-Media)
$fileCount = Get-Count ('SELECT ' + $bt + 'File' + $bt + ' FROM ' + $bt + 'File' + $bt)
$compCount = Get-Count ('SELECT ' + $bt + 'Component' + $bt + ' FROM ' + $bt + 'Component' + $bt)
$fcCount   = Get-Count ('SELECT ' + $bt + 'Feature_' + $bt + ' FROM ' + $bt + 'FeatureComponents' + $bt)
$assocFree = $true
foreach($t in @('Extension','ProgId','Class','MIME','Registry')){
  if(Test-Table $t){
    $n = Get-Count ('SELECT * FROM ' + $bt + $t + $bt)
    if($n -gt 0){ $assocFree = $false }
  }
}

$dataDirManaged = $false
foreach($c in ($dirs | Where-Object { $_.parent -eq 'LocalAppDataFolder' })){
  $long = $c.default
  if($long){ $parts = $long.Split([char]124); $long = $parts[$parts.Count-1] }
  if($long -ieq 'VariAI'){ $dataDirManaged = $true }
}

$installChainOk = (@($dirs | Where-Object { $_.key -eq 'LocalAppDataFolder' -and $_.parent -eq 'TARGETDIR' }).Count -eq 1)
$installChainOk = $installChainOk -and (@($dirs | Where-Object { $_.key -eq 'LOCALPROGRAMS' -and $_.parent -eq 'LocalAppDataFolder' }).Count -eq 1)
$installChainOk = $installChainOk -and (@($dirs | Where-Object { $_.key -eq 'INSTALLDIR' -and $_.parent -eq 'LOCALPROGRAMS' }).Count -eq 1)
$userShortcuts = (@($shortcuts | Where-Object { $_.directory -eq 'DesktopFolder' }).Count -eq 1)
$userShortcuts = $userShortcuts -and (@($shortcuts | Where-Object { $_.directory -eq 'ProgramMenuFolder' }).Count -eq 1)
$userShortcuts = $userShortcuts -and (@($shortcuts | Where-Object { $_.target -and $_.target.StartsWith('[#') }).Count -eq 2)
$embeddedCabinet = ($media.Count -ge 1 -and $media[0].cabinet -and $media[0].cabinet.StartsWith('#'))
$countsConsistent = ($fileCount -eq $compCount -and $fileCount -eq $fcCount -and $fileCount -gt 0)
$purePerUser = ($props['ALLUSERS'] -ne '1' -and $props['ALLUSERS'] -ne '2')

$result = [ordered]@{
  properties = $props
  template = $template
  directories = $dirs
  shortcuts = $shortcuts
  media = $media
  counts = [ordered]@{ files=$fileCount; components=$compCount; featureComponents=$fcCount; directories=$dirs.Count; shortcuts=$shortcuts.Count }
  checks = [ordered]@{
    x64Template = ($template -like 'x64*')
    purePerUser = $purePerUser
    installChainOk = $installChainOk
    userShortcuts = $userShortcuts
    associationFree = $assocFree
    dataDirNotManaged = (-not $dataDirManaged)
    embeddedCabinet = $embeddedCabinet
    countsConsistent = $countsConsistent
  }
}
$result | ConvertTo-Json -Depth 8