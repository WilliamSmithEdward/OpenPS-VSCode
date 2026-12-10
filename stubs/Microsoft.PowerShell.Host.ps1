# Bundled OpenPS stubs for Microsoft.PowerShell.Host

<#
.SYNOPSIS
Creates a record of all or part of a PowerShell session to a text file.
#>
function Start-Transcript {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0)]
        [string]$Path,
        [string]$OutputDirectory,
        [switch]$Append,
        [switch]$Force,
        [switch]$NoClobber,
        [switch]$IncludeInvocationHeader,
        [switch]$UseMinimalHeader
    )
}

<#
.SYNOPSIS
Stops a transcript.
#>
function Stop-Transcript {
    [CmdletBinding()]
    param()
}
