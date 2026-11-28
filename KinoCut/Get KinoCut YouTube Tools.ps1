param([Parameter(Mandatory)][string]$Destination)

$ErrorActionPreference = 'Stop'
$ytTag = '2026.11.23'
$denoTag = 'v2.9.8'
$toolRoot = Join-Path $Destination "$ytTag-$denoTag"
$licenses = Join-Path $toolRoot 'licenses'
$yt = Join-Path $toolRoot 'yt-dlp.exe'
$deno = Join-Path $toolRoot 'deno.exe'
$denoArchive = Join-Path $toolRoot 'deno.zip'

function Get-ReleaseFile($Url, $Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) { return }
    & curl.exe --fail --location --silent --show-error --retry 2 --output "$Path.part" $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed for $Url." }
    Move-Item -LiteralPath "$Path.part" -Destination $Path
}

function Confirm-ReleaseHash($Path, $Sha256) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Sha256) {
        Remove-Item -LiteralPath $Path
        throw "Release checksum failed for $Path."
    }
}

New-Item -ItemType Directory -Path $licenses -Force | Out-Null
Get-ReleaseFile "https://github.com/yt-dlp/yt-dlp/releases/download/$ytTag/yt-dlp.exe" $yt
Confirm-ReleaseHash $yt '622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c'
Get-ReleaseFile "https://github.com/denoland/deno/releases/download/$denoTag/deno-x86_64-pc-windows-msvc.zip" $denoArchive
Confirm-ReleaseHash $denoArchive 'cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf'
if (!(Test-Path -LiteralPath $deno -PathType Leaf)) {
    Expand-Archive -LiteralPath $denoArchive -DestinationPath $toolRoot
}
Get-ReleaseFile "https://raw.githubusercontent.com/yt-dlp/yt-dlp/$ytTag/LICENSE" "$licenses/yt-dlp-LICENSE.txt"
Get-ReleaseFile "https://raw.githubusercontent.com/yt-dlp/yt-dlp/$ytTag/THIRD_PARTY_LICENSES.txt" "$licenses/yt-dlp-THIRD-PARTY.txt"
Get-ReleaseFile "https://raw.githubusercontent.com/denoland/deno/$denoTag/LICENSE.md" "$licenses/deno-LICENSE.md"
$toolRoot
