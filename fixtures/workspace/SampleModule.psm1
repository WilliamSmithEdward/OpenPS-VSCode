#Requires -Version 7.0

enum ServiceStatus {
    Stopped = 0
    Running = 1
    Degraded = 2
}

class EntityBase {
    [string]$Id

    EntityBase([string]$id) {
        $this.Id = $id
    }

    [string] Describe() {
        return "Entity:$($this.Id)"
    }
}

class UserProfile : EntityBase {
    [string]$DisplayName
    [ServiceStatus]$Status = [ServiceStatus]::Running

    UserProfile([string]$id, [string]$displayName) : base($id) {
        $this.DisplayName = $displayName
    }

    [string] Describe() {
        return "$($this.DisplayName) ($($this.Id))"
    }

    [string] Greet([string]$prefix) {
        return "$prefix, $($this.DisplayName)!"
    }
}

<#
.SYNOPSIS
Formats a friendly greeting for a PowerShell user.
.PARAMETER Name
Display name of the recipient.
.PARAMETER Tone
Tone style for the greeting.
.EXAMPLE
Get-UserGreeting -Name 'Ada' -Tone 'Formal'
.OUTPUTS
System.String
#>
function Get-UserGreeting {
    [CmdletBinding()]
    [Alias('gug')]
    [OutputType([string])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Name,

        [ValidateSet('Casual', 'Formal', 'Brief')]
        [string]$Tone = 'Casual'
    )

    process {
        switch ($Tone) {
            'Formal' { "Good day, $Name." }
            'Brief' { "Hi $Name" }
            default { "Hello, $Name!" }
        }
    }
}

<#
.SYNOPSIS
Returns a list of active user profiles.
.OUTPUTS
UserProfile
#>
function Get-ActiveUsers {
    [CmdletBinding()]
    [OutputType([UserProfile])]
    param()

    return @(
        [UserProfile]::new('u-1', 'Ada Lovelace')
        [UserProfile]::new('u-2', 'Grace Hopper')
    )
}

Export-ModuleMember -Function 'Get-UserGreeting', 'Get-ActiveUsers' -Alias 'gug'
