# build_msi.ps1 - Build a per-user x64 VariAI MSI from a payload directory.
# Built-in Windows tools only: WindowsInstaller COM + makecab.exe. No elevation, no UI, no auto-launch.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$DistDir,
  [Parameter(Mandatory=$true)][string]$OutMsi,
  [string]$ProductName = 'VariAI',
  [string]$Manufacturer = 'VariAI',
  [string]$ProductVersion = '0.1.0',
  [string]$ProductCode = '',
  [int]$ProductLanguage = 2052
)
$ErrorActionPreference = 'Stop'
$bt = [char]96
$bs = [char]92
function Say($m){ Write-Host ('[build-msi] ' + $m) }
$work = $null
trap {
  if($work){
    $tmpRoot = [IO.Path]::GetTempPath().TrimEnd($bs)
    $tmpPrefix = $tmpRoot + $bs
    $full = [IO.Path]::GetFullPath([string]$work)
    $leaf = [IO.Path]::GetFileName($full)
    if($full.StartsWith($tmpPrefix, [StringComparison]::OrdinalIgnoreCase) -and $leaf.StartsWith('variai-msi-')){
      Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  break
}

if(-not (Test-Path -LiteralPath $DistDir -PathType Container)){ throw ('DistDir not found: ' + $DistDir) }
$DistDir = (Resolve-Path -LiteralPath $DistDir).Path.TrimEnd($bs)
$rootExe = Join-Path $DistDir 'VariAI.exe'
if(-not (Test-Path -LiteralPath $rootExe -PathType Leaf)){ throw ('VariAI.exe not found at payload root: ' + $rootExe) }
if(-not $ProductCode){ $ProductCode = '{' + ([guid]::NewGuid().ToString().ToUpper()) + '}' }
$packageCode = '{' + ([guid]::NewGuid().ToString().ToUpper()) + '}'
Say ('DistDir=' + $DistDir)
Say ('OutMsi=' + $OutMsi + ' ver=' + $ProductVersion + ' code=' + $ProductCode)

# ---------- enumerate payload ----------
$allFiles = Get-ChildItem -LiteralPath $DistDir -Recurse -File | Sort-Object FullName
if($allFiles.Count -eq 0){ throw 'No files found under DistDir' }

$dirRows = New-Object System.Collections.ArrayList
$dirKeyByRel = @{}
[void]$dirRows.Add(@{ key='TARGETDIR'; parent=$null; default='SourceDir' })
[void]$dirRows.Add(@{ key='LocalAppDataFolder'; parent='TARGETDIR'; default='.' })
[void]$dirRows.Add(@{ key='DesktopFolder'; parent='TARGETDIR'; default='.' })
[void]$dirRows.Add(@{ key='ProgramMenuFolder'; parent='TARGETDIR'; default='.' })
[void]$dirRows.Add(@{ key='LOCALPROGRAMS'; parent='LocalAppDataFolder'; default='Programs' })
[void]$dirRows.Add(@{ key='INSTALLDIR'; parent='LOCALPROGRAMS'; default='VariAI' })
$dirKeyByRel[''] = 'INSTALLDIR'
$script:dirSeq = 0
function Get-DirDefault($leaf, $idx){
  $base = [IO.Path]::GetFileNameWithoutExtension($leaf)
  $ext  = [IO.Path]::GetExtension($leaf).TrimStart('.')
  $asciiSafe = ($leaf -match '^[A-Za-z0-9_-]+([.][A-Za-z0-9]{1,3})?$') -and ($base.Length -le 8) -and ($ext.Length -le 3)
  if($asciiSafe){ return $leaf }
  return ('d{0:D4}|{1}' -f $idx, $leaf)
}
function Ensure-Dir($relDir){
  if([string]::IsNullOrEmpty($relDir)){ return 'INSTALLDIR' }
  if($dirKeyByRel.ContainsKey($relDir)){ return $dirKeyByRel[$relDir] }
  $parentRel = Split-Path $relDir -Parent
  if(-not $parentRel){ $parentRel = '' }
  $parentKey = Ensure-Dir $parentRel
  $leaf = Split-Path $relDir -Leaf
  $script:dirSeq++
  $key = 'dir{0:D4}' -f $script:dirSeq
  $def = Get-DirDefault $leaf $script:dirSeq
  [void]$dirRows.Add(@{ key=$key; parent=$parentKey; default=$def })
  $dirKeyByRel[$relDir] = $key
  return $key
}
function Get-FileMsiName($longName, $idx){
  $e = [IO.Path]::GetExtension($longName).TrimStart('.')
  if($e.Length -gt 3){ $e = $e.Substring(0,3) }
  $short = 'f{0:D4}' -f $idx
  if($e){ $short = $short + '.' + $e }
  return ($short + '|' + $longName)
}

$fileRows = @()
$idx = 0
foreach($f in $allFiles){
  $idx++
  $rel = $f.FullName.Substring($DistDir.Length).TrimStart($bs, '/')
  $relDir = Split-Path $rel -Parent
  if(-not $relDir){ $relDir = '' }
  $dirKey = Ensure-Dir $relDir
  $fileKey = 'f{0:D4}' -f $idx
  $compKey = 'c{0:D4}' -f $idx
  $compGuid = '{' + ([guid]::NewGuid().ToString().ToUpper()) + '}'
  $fileRows += [pscustomobject]@{
    idx=$idx; fileKey=$fileKey; compKey=$compKey; guid=$compGuid
    dirKey=$dirKey; msiName=(Get-FileMsiName $f.Name $idx)
    size=$f.Length; rel=$rel; full=$f.FullName
  }
}
$exeRow = $fileRows | Where-Object { $_.rel -ieq 'VariAI.exe' } | Select-Object -First 1
if(-not $exeRow){ throw 'VariAI.exe not found in enumerated payload' }
Say ('files=' + $fileRows.Count + ' dirs=' + $dirRows.Count + ' exeKey=' + $exeRow.fileKey)
# ---------- stage ASCII cab + makecab ----------
$work = Join-Path ([IO.Path]::GetTempPath()) ('variai-msi-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'stage'
$cabdir = Join-Path $work 'cab'
New-Item -ItemType Directory -Force -Path $stage,$cabdir | Out-Null
foreach($r in $fileRows){ Copy-Item -LiteralPath $r.full -Destination (Join-Path $stage $r.fileKey) -Force }
$q = [char]34
$ddf = Join-Path $work 'build.ddf'
$ddfLines = @(
  '.OPTION EXPLICIT',
  '.Set CabinetNameTemplate=cab1.cab',
  '.Set DiskDirectoryTemplate=cab',
  '.Set MaxDiskSize=2147483136',
  '.Set CompressionType=MSZIP',
  '.Set Cabinet=on'
)
foreach($r in $fileRows){
  $relSrc = 'stage' + $bs + $r.fileKey
  $ddfLines += ($q + $relSrc + $q + ' ' + $q + $r.fileKey + $q)
}
[IO.File]::WriteAllLines($ddf, $ddfLines, [Text.Encoding]::ASCII)
Say 'running makecab...'
Push-Location $work
try { & makecab.exe /f build.ddf | Out-Null } finally { Pop-Location }
$cab = Join-Path $cabdir 'cab1.cab'
if(-not (Test-Path -LiteralPath $cab -PathType Leaf)){ throw ('makecab did not produce ' + $cab + ' exit=' + $LASTEXITCODE) }
Say ('cab size=' + (Get-Item $cab).Length)

# ---------- create MSI ----------
if(Test-Path -LiteralPath $OutMsi){ throw ('Output MSI already exists, refusing to overwrite: ' + $OutMsi + ' (remove it manually to rebuild)') }
$outParent = Split-Path $OutMsi -Parent
if($outParent -and -not (Test-Path -LiteralPath $outParent)){ New-Item -ItemType Directory -Force -Path $outParent | Out-Null }
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.OpenDatabase($OutMsi, 3)
$si = $db.SummaryInformation(19)
$si.Property(1) = 936
$si.Property(2) = 'VariAI Setup'
$si.Property(3) = $ProductName
$si.Property(4) = $Manufacturer
$si.Property(7) = ('x64;' + $ProductLanguage)
$si.Property(9) = $packageCode
$si.Property(14) = 200
$si.Property(15) = 10
$si.Persist()

function Exec-Sql($sql){
  $v = $db.OpenView($sql)
  $v.Execute()
  $v.Close()
}
function Insert-Row($table, $columns, $values){
  $colList = ($columns | ForEach-Object { $bt + $_ + $bt }) -join ','
  $place = ($columns | ForEach-Object { '?' }) -join ','
  $sql = 'INSERT INTO ' + $bt + $table + $bt + ' (' + $colList + ') VALUES (' + $place + ')'
  $rec = $installer.CreateRecord($columns.Count)
  for($k=0; $k -lt $columns.Count; $k++){
    $val = $values[$k]
    if($null -eq $val){ continue }
    if($val -is [int] -or $val -is [long]){ $rec.IntegerData($k+1) = [int]$val }
    else { $rec.StringData($k+1) = [string]$val }
  }
  $v = $db.OpenView($sql)
  $v.Execute($rec)
  $v.Close()
}
# ---- table DDL ----
Exec-Sql 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) NOT NULL PRIMARY KEY `Property`)'
Exec-Sql 'CREATE TABLE `Directory` (`Directory` CHAR(72) NOT NULL, `Directory_Parent` CHAR(72), `DefaultDir` CHAR(255) NOT NULL PRIMARY KEY `Directory`)'
Exec-Sql 'CREATE TABLE `Component` (`Component` CHAR(72) NOT NULL, `ComponentId` CHAR(38), `Directory_` CHAR(72) NOT NULL, `Attributes` SHORT NOT NULL, `Condition` CHAR(255), `KeyPath` CHAR(72) PRIMARY KEY `Component`)'
Exec-Sql 'CREATE TABLE `Feature` (`Feature` CHAR(72) NOT NULL, `Feature_Parent` CHAR(72), `Title` CHAR(255), `Description` CHAR(0), `Display` SHORT, `Level` SHORT NOT NULL, `Directory_` CHAR(72), `Attributes` SHORT PRIMARY KEY `Feature`)'
Exec-Sql 'CREATE TABLE `FeatureComponents` (`Feature_` CHAR(72) NOT NULL, `Component_` CHAR(72) NOT NULL PRIMARY KEY `Feature_`, `Component_`)'
Exec-Sql 'CREATE TABLE `File` (`File` CHAR(72) NOT NULL, `Component_` CHAR(72) NOT NULL, `FileName` CHAR(255) NOT NULL, `FileSize` LONG NOT NULL, `Version` CHAR(32), `Language` CHAR(20), `Attributes` SHORT, `Sequence` LONG PRIMARY KEY `File`)'
Exec-Sql 'CREATE TABLE `Media` (`DiskId` SHORT NOT NULL, `LastSequence` LONG, `DiskPrompt` CHAR(64), `Cabinet` CHAR(255), `VolumeLabel` CHAR(32), `Source` CHAR(72) PRIMARY KEY `DiskId`)'
Exec-Sql 'CREATE TABLE `Shortcut` (`Shortcut` CHAR(72) NOT NULL, `Directory_` CHAR(72) NOT NULL, `Name` CHAR(128) NOT NULL, `Component_` CHAR(72) NOT NULL, `Target` CHAR(255) NOT NULL, `Arguments` CHAR(255), `Description` CHAR(255), `Hotkey` SHORT, `Icon_` CHAR(72), `IconIndex` SHORT, `ShowCmd` SHORT, `WkDir` CHAR(72) PRIMARY KEY `Shortcut`)'
$seqDdl = 'CREATE TABLE `{0}` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT PRIMARY KEY `Action`)'
foreach($seqTable in @('InstallExecuteSequence','AdminExecuteSequence','InstallUISequence','AdminUISequence')){ Exec-Sql ($seqDdl -f $seqTable) }

# ---- Property: pure per-user (deliberately no ALLUSERS=1/2, no MSIINSTALLPERUSER) ----
Insert-Row 'Property' @('Property','Value') @('ProductCode',$ProductCode)
Insert-Row 'Property' @('Property','Value') @('ProductName',$ProductName)
Insert-Row 'Property' @('Property','Value') @('ProductVersion',$ProductVersion)
Insert-Row 'Property' @('Property','Value') @('Manufacturer',$Manufacturer)
Insert-Row 'Property' @('Property','Value') @('ProductLanguage',[string]$ProductLanguage)

foreach($d in $dirRows){ Insert-Row 'Directory' @('Directory','Directory_Parent','DefaultDir') @($d.key, $d.parent, $d.default) }

Insert-Row 'Feature' @('Feature','Feature_Parent','Title','Description','Display','Level','Directory_','Attributes') @('VariAI',$null,$ProductName,$null,0,1,$null,0)

foreach($r in $fileRows){
  Insert-Row 'Component' @('Component','ComponentId','Directory_','Attributes','Condition','KeyPath') @($r.compKey, $r.guid, $r.dirKey, 256, $null, $r.fileKey)
  Insert-Row 'File' @('File','Component_','FileName','FileSize','Version','Language','Attributes','Sequence') @($r.fileKey, $r.compKey, $r.msiName, [long]$r.size, $null, $null, 0, [long]$r.idx)
  Insert-Row 'FeatureComponents' @('Feature_','Component_') @('VariAI', $r.compKey)
}

Insert-Row 'Media' @('DiskId','LastSequence','DiskPrompt','Cabinet','VolumeLabel','Source') @(1, [long]$fileRows.Count, $null, '#cab1.cab', $null, $null)

$exeTarget = '[#' + $exeRow.fileKey + ']'
foreach($sc in @(@{ key='scDesktop'; dir='DesktopFolder' }, @{ key='scStartMenu'; dir='ProgramMenuFolder' })){
  Insert-Row 'Shortcut' @('Shortcut','Directory_','Name','Component_','Target','Arguments','Description','Hotkey','Icon_','IconIndex','ShowCmd','WkDir') @($sc.key, $sc.dir, 'VariAI', $exeRow.compKey, $exeTarget, $null, 'VariAI', $null, $null, $null, $null, 'INSTALLDIR')
}
# ---- standard action sequences (conditions NULL; actions are install/uninstall state-aware) ----
$installExec = @(
  @('CostInitialize',800), @('FileCost',900), @('CostFinalize',1000),
  @('InstallValidate',1400), @('InstallInitialize',1500),
  @('ProcessComponents',1600), @('UnpublishComponents',1700), @('UnpublishFeatures',1800),
  @('RemoveShortcuts',3200), @('RemoveFiles',3500), @('RemoveFolders',3600),
  @('CreateFolders',3700), @('InstallFiles',4000), @('CreateShortcuts',4500),
  @('RegisterUser',6000), @('RegisterProduct',6100),
  @('PublishComponents',6200), @('PublishFeatures',6300), @('PublishProduct',6400),
  @('InstallFinalize',6600)
)
$adminExec = @(
  @('CostInitialize',800), @('FileCost',900), @('CostFinalize',1000),
  @('InstallValidate',1400), @('InstallInitialize',1500),
  @('InstallAdminPackage',3900), @('InstallFiles',4000), @('InstallFinalize',6600)
)
$uiSeq = @(
  @('CostInitialize',800), @('FileCost',900), @('CostFinalize',1000), @('ExecuteAction',1300)
)
foreach($a in $installExec){ Insert-Row 'InstallExecuteSequence' @('Action','Condition','Sequence') @($a[0], $null, [int]$a[1]) }
foreach($a in $adminExec){ Insert-Row 'AdminExecuteSequence' @('Action','Condition','Sequence') @($a[0], $null, [int]$a[1]) }
foreach($a in $uiSeq){
  Insert-Row 'InstallUISequence' @('Action','Condition','Sequence') @($a[0], $null, [int]$a[1])
  Insert-Row 'AdminUISequence' @('Action','Condition','Sequence') @($a[0], $null, [int]$a[1])
}

# ---- embed cabinet into _Streams (Media.Cabinet = '#cab1.cab') ----
$storSql = 'INSERT INTO ' + $bt + '_Streams' + $bt + ' (' + $bt + 'Name' + $bt + ', ' + $bt + 'Data' + $bt + ') VALUES (?,?)'
$storView = $db.OpenView($storSql)
$storRec = $installer.CreateRecord(2)
$storRec.StringData(1) = 'cab1.cab'
$storRec.SetStream(2, $cab)
$storView.Execute($storRec)
$storView.Close()

$db.Commit()
Say ('committed MSI: ' + $OutMsi + ' size=' + (Get-Item -LiteralPath $OutMsi).Length)
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
Say 'DONE'