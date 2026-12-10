# Bundled OpenPS stubs for PowerShellGet

<#
.SYNOPSIS
Downloads one or more modules from a repository and installs them on the local computer.
#>
function Install-Module {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string]$MinimumVersion,
        [string]$MaximumVersion,
        [string]$RequiredVersion,
        [string[]]$Repository,
        [ValidateSet('CurrentUser', 'AllUsers')]
        [string]$Scope = 'CurrentUser',
        [switch]$Force,
        [switch]$AllowClobber,
        [switch]$AllowPrerelease,
        [switch]$SkipPublisherCheck,
        [switch]$AcceptLicense,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Finds modules in a repository that match specified criteria.
#>
function Find-Module {
    [CmdletBinding()]
    [OutputType([pscustomobject[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string]$MinimumVersion,
        [string]$MaximumVersion,
        [string]$RequiredVersion,
        [switch]$AllVersions,
        [string[]]$Repository,
        [string[]]$Tag,
        [string]$Filter,
        [switch]$AllowPrerelease
    )
}

<#
.SYNOPSIS
Downloads and installs the newest version of specified modules from an online gallery.
#>
function Update-Module {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string]$RequiredVersion,
        [string]$MaximumVersion,
        [switch]$Force,
        [switch]$AllowPrerelease,
        [switch]$AcceptLicense,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Uninstalls a module installed with Install-Module.
#>
function Uninstall-Module {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [string]$MinimumVersion,
        [string]$RequiredVersion,
        [string]$MaximumVersion,
        [switch]$AllVersions,
        [switch]$Force,
        [switch]$AllowPrerelease
    )
}

<#
.SYNOPSIS
Gets installed modules on a computer.
#>
function Get-InstalledModule {
    [CmdletBinding()]
    [OutputType([pscustomobject[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string]$MinimumVersion,
        [string]$RequiredVersion,
        [string]$MaximumVersion,
        [switch]$AllVersions,
        [switch]$AllowPrerelease
    )
}

<#
.SYNOPSIS
Saves a module locally without installing it.
#>
function Save-Module {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [Parameter(Mandatory, Position = 1)]
        [string]$Path,
        [string]$MinimumVersion,
        [string]$RequiredVersion,
        [string[]]$Repository,
        [switch]$Force,
        [switch]$AllowPrerelease
    )
}

<#
.SYNOPSIS
Publishes a specified module from the local computer to an online gallery.
#>
function Publish-Module {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0)]
        [string]$Path,
        [string]$Name,
        [string]$NuGetApiKey,
        [string]$Repository = 'PSGallery',
        [string]$ReleaseNotes,
        [string[]]$Tags,
        [uri]$ProjectUri,
        [uri]$LicenseUri,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Gets registered PowerShell module repositories.
#>
function Get-PSRepository {
    [CmdletBinding()]
    [OutputType([pscustomobject[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name
    )
}

<#
.SYNOPSIS
Registers a PowerShell repository.
#>
function Register-PSRepository {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [uri]$SourceLocation,
        [uri]$PublishLocation,
        [ValidateSet('Trusted', 'Untrusted')]
        [string]$InstallationPolicy = 'Untrusted'
    )
}

<#
.SYNOPSIS
Sets values for a registered repository.
#>
function Set-PSRepository {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [uri]$SourceLocation,
        [uri]$PublishLocation,
        [ValidateSet('Trusted', 'Untrusted')]
        [string]$InstallationPolicy
    )
}
