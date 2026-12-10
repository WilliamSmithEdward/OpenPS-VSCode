# Bundled OpenPS stubs for Microsoft.PowerShell.PSResourceGet

<#
.SYNOPSIS
Installs resources (modules and scripts) from a registered repository.
#>
function Install-PSResource {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string]$Version,
        [switch]$Prerelease,
        [string[]]$Repository,
        [ValidateSet('CurrentUser', 'AllUsers')]
        [string]$Scope = 'CurrentUser',
        [switch]$TrustRepository,
        [switch]$Reinstall,
        [switch]$SkipDependencyCheck,
        [switch]$AcceptLicense,
        [switch]$PassThru,
        [pscredential]$Credential
    )
}

<#
.SYNOPSIS
Searches registered repositories for modules and scripts.
#>
function Find-PSResource {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string]$Version,
        [ValidateSet('Module', 'Script', 'DscResource', 'RoleCapability', 'Command', 'None')]
        [string[]]$Type,
        [string[]]$Tag,
        [string[]]$Repository,
        [switch]$Prerelease,
        [switch]$IncludeDependencies,
        [pscredential]$Credential
    )
}

<#
.SYNOPSIS
Updates installed PSResources to the newest version from a repository.
#>
function Update-PSResource {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string]$Version,
        [switch]$Prerelease,
        [string[]]$Repository,
        [ValidateSet('CurrentUser', 'AllUsers')]
        [string]$Scope,
        [switch]$TrustRepository,
        [switch]$SkipDependencyCheck,
        [switch]$AcceptLicense,
        [switch]$PassThru,
        [pscredential]$Credential
    )
}

<#
.SYNOPSIS
Uninstalls modules and scripts installed via PSResourceGet.
#>
function Uninstall-PSResource {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string]$Version,
        [ValidateSet('CurrentUser', 'AllUsers')]
        [string]$Scope,
        [switch]$SkipDependencyCheck
    )
}

<#
.SYNOPSIS
Returns a list of installed PowerShell modules and scripts.
#>
function Get-InstalledPSResource {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string]$Version,
        [string]$Path,
        [ValidateSet('CurrentUser', 'AllUsers')]
        [string]$Scope
    )
}

<#
.SYNOPSIS
Downloads a module or script to a local directory without installing it.
#>
function Save-PSResource {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string]$Version,
        [string]$Path = '.',
        [string[]]$Repository,
        [switch]$Prerelease,
        [switch]$TrustRepository,
        [switch]$SkipDependencyCheck,
        [switch]$AsNupkg,
        [switch]$PassThru,
        [pscredential]$Credential
    )
}

<#
.SYNOPSIS
Publishes a PowerShell module or script to a PSResource repository.
#>
function Publish-PSResource {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [string]$DestinationPath,
        [string]$Repository = 'PSGallery',
        [string]$ApiKey,
        [pscredential]$Credential,
        [switch]$SkipDependenciesCheck,
        [switch]$SkipModuleManifestValidate
    )
}

<#
.SYNOPSIS
Gets registered PSResource repositories.
#>
function Get-PSResourceRepository {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name
    )
}

<#
.SYNOPSIS
Registers a PSResource repository.
#>
function Register-PSResourceRepository {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0)]
        [string]$Name,
        [Parameter(Position = 1)]
        [uri]$Uri,
        [switch]$Trusted,
        [int]$Priority = 50,
        [ValidateSet('Unspecified', 'v2', 'v3', 'Local', 'ContainerRegistry')]
        [string]$ApiVersion,
        [switch]$PSGallery,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Unregisters a PSResource repository.
#>
function Unregister-PSResourceRepository {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name
    )
}

<#
.SYNOPSIS
Modifies properties of a registered PSResource repository.
#>
function Set-PSResourceRepository {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [uri]$Uri,
        [bool]$Trusted,
        [int]$Priority,
        [switch]$PassThru
    )
}
