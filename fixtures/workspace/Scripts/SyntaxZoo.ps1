#Requires -Version 7.3
using namespace System.Collections.Generic

#region Syntax Zoo

[Flags()]
enum AccessFlags {
    None  = 0
    Read  = 1
    Write = 2
}

class ZooItem {
    hidden [int]$_secret = 0x2A
    static [string]$Category = 'Zoo'
    [string]$Label

    ZooItem([string]$label) {
        $this.Label = $label
    }

    [string] FormatTag([string]$prefix) {
        return "${prefix}:$($this.Label)"
    }
}

<#
.SYNOPSIS
Exercises PowerShell 5.1 through 7.5 syntax features.
.PARAMETER InputPath
Path to inspect.
#>
function Test-SyntaxZoo {
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([PSCustomObject])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [ValidateNotNullOrEmpty()]
        [string]$InputPath,

        [ValidateSet('Fast', 'Full')]
        [string]$Mode = 'Fast',

        [switch]$Detailed
    )

    begin {
        $sizeLimit = 10mb
        $mask = 0b1010_0101
        $range = 1..5
        $rawHere = @'
Literal $notExpanded line 1
Line 2
'@
        $expHere = @"
Expanded path: $InputPath
Count: $($range.Count)
"@
    }

    process {
        $label = $Mode -eq 'Full' ? 'full-run' : 'fast-run'
        $fallback = $null ?? 'default'
        $fallback ??= 'still-default'

        $splat = @{
            Path        = $InputPath
            ErrorAction = 'SilentlyContinue'
        }
        $items = Get-ChildItem @splat 2>&1

        foreach ($n in $range) {
            if ($n -gt 3 -and $n -le 5) {
                Write-Verbose "Item $n ($label)"
            }
            elseif ($n -eq 2) {
                continue
            }
            else {
                $null = $n
            }
        }

        switch -Regex ($Mode) {
            '^Fa' { $tag = 'fast' }
            '^Fu' { $tag = 'full' }
            default { $tag = 'other' }
        }

        try {
            $obj = [ZooItem]::new($tag)
            $safeLen = ${obj}?.Label.Length
            $firstChar = ${range}?[0]
            Write-Output ($obj.FormatTag($fallback)) && Write-Verbose "Len=$safeLen First=$firstChar"
        }
        catch [System.InvalidOperationException] {
            Write-Warning $_.Exception.Message
        }
        catch {
            throw
        }
        finally {
            $null = $sizeLimit + $mask
        }

        [PSCustomObject]@{
            Mode   = $Mode
            Raw    = $rawHere
            Expand = $expHere
            Items  = $items
        }
    }

    end {
        Write-Verbose 'Done'
    }

    clean {
        Write-Verbose 'Cleanup'
    }
}

#endregion
