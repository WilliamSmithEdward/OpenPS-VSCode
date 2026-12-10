# Bundled OpenPS stubs for Microsoft.PowerShell.Archive

<#
.SYNOPSIS
Creates a compressed archive, or zipped file, from specified files and directories.
#>
function Compress-Archive {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string]$DestinationPath,
        [string[]]$LiteralPath,
        [ValidateSet('Optimal', 'NoCompression', 'Fastest')]
        [string]$CompressionLevel = 'Optimal',
        [switch]$Update,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Extracts files from a specified archive (zipped) file.
#>
function Expand-Archive {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Path,
        [Parameter(Position = 1)]
        [string]$DestinationPath,
        [string]$LiteralPath,
        [switch]$Force,
        [switch]$PassThru
    )
}
