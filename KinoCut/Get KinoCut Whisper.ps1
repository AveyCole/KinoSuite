param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Path $Root -Force | Out-Null

function Get-VerifiedFile($Url, $Name, $Hash) {
    $path = Join-Path $Root $Name
    if (!(Test-Path -LiteralPath $path)) {
        & curl.exe -fsSL --retry 2 -o "$path.part" $Url
        if ($LASTEXITCODE -ne 0) { throw "Could not download $Name." }
        Move-Item -LiteralPath "$path.part" -Destination $path
    }
    if ((Get-FileHash -LiteralPath $path).Hash -ne $Hash) { throw "Checksum failed for $path." }
    $path
}

$zip = Get-VerifiedFile 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip' 'whisper-bin-x64.zip' '0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9'
$model = Get-VerifiedFile 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin?download=true' 'ggml-tiny.en.bin' '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f'
if (!(Test-Path -LiteralPath "$Root/Release/whisper-cli.exe")) {
    Expand-Archive -LiteralPath $zip -DestinationPath $Root -Force
}
$license = Join-Path $Root 'LICENSE.txt'
if (!(Test-Path -LiteralPath $license)) {
    & curl.exe -fsSL --retry 2 -o "$license.part" 'https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.7.6/LICENSE'
    if ($LASTEXITCODE -ne 0) { throw 'Could not download the Whisper license.' }
    Move-Item -LiteralPath "$license.part" -Destination $license
}
$Root
