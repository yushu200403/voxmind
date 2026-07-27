param(
    [string]$Path = "."
)

$extensionsToExclude = @('.json', '.lock', '.svg', '.png', '.ico', '.woff', '.woff2', '.ttf', '.eot', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.mp4', '.mp3', '.wav', '.ogg', '.yaml', '.yml', '.db', '.db-shm', '.db-wal', '.bin', '.txt')
$dirsToExclude = @('node_modules', '.git', '.claude', '.local', 'dist', '.config', '.vscode')

$files = Get-ChildItem -Recurse -File -Path $Path | Where-Object {
    $exclude = $false
    foreach ($ext in $extensionsToExclude) {
        if ($_.Extension -eq $ext) { $exclude = $true; break }
    }
    foreach ($dir in $dirsToExclude) {
        if ($_.FullName -match [regex]::Escape($dir)) { $exclude = $true; break }
    }
    -not $exclude
}

$totalLines = 0
$fileCount = 0
$results = @()

foreach ($f in $files) {
    $lines = (Get-Content $f.FullName | Measure-Object -Line).Lines
    $totalLines += $lines
    $fileCount++
    $results += [PSCustomObject]@{ File = $f.FullName; Lines = $lines }
}

Write-Host "=== 代码统计概览 ==="
Write-Host "总文件数: $fileCount"
Write-Host "总行数: $totalLines"
Write-Host ""

$results | Sort-Object Lines -Descending | Select-Object -First 20 | Format-Table Lines, File -AutoSize

Write-Host ""
Write-Host "=== 文件类型统计 ==="
$files | Group-Object Extension | Sort-Object Count -Descending | Select-Object Count, Name | Format-Table -AutoSize