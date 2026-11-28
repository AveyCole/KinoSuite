param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$base = 'https://huggingface.co/Xenova/wav2vec2-base-960h/resolve/a19f851'
$files = @(
    @{Name='model.onnx'; Source="$base/onnx/model_quantized.onnx?download=true"; Hash='CD5040C147381580ED73258143DD8E0C28E800A09E74EE42EE2B3E8CB4D760A3'},
    @{Name='vocab.json'; Source="$base/vocab.json"; Hash='4178DB26B3C7570F6A47F14AC6A1C7B32950B8C2800FB097287E53776934F1C5'}
)
foreach ($file in $files) {
    $path = Join-Path $Destination $file.Name
    if ((Test-Path -LiteralPath $path) -and (Get-FileHash -LiteralPath $path).Hash -eq $file.Hash) { continue }
    Invoke-WebRequest -Uri $file.Source -OutFile "$path.tmp"
    if ((Get-FileHash -LiteralPath "$path.tmp").Hash -ne $file.Hash) { throw "Word alignment checksum mismatch for $($file.Name)." }
    Move-Item -LiteralPath "$path.tmp" -Destination $path -Force
}
$license = Join-Path $Destination 'LICENSE.txt'
if (!(Test-Path -LiteralPath $license)) {
    Invoke-WebRequest -Uri 'https://www.apache.org/licenses/LICENSE-2.0.txt' -OutFile $license
}
Set-Content -LiteralPath (Join-Path $Destination 'MODEL.txt') -Value @(
    'wav2vec2-base-960h by Facebook AI and ONNX conversion by Xenova (Apache-2.0)'
    'https://huggingface.co/facebook/wav2vec2-base-960h'
    'https://huggingface.co/Xenova/wav2vec2-base-960h/tree/a19f851'
)
$Destination
