# Bundled OpenPS stubs for Microsoft.PowerShell.Security

<#
.SYNOPSIS
Gets a credential object based on a user name and password.
#>
function Get-Credential {
    [CmdletBinding()]
    [OutputType([pscredential])]
    param(
        [Parameter(Position = 0)]
        [string]$UserName,
        [string]$Message,
        [string]$Title
    )
}

<#
.SYNOPSIS
Gets the execution policies for the current session.
#>
function Get-ExecutionPolicy {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [ValidateSet('MachinePolicy', 'UserPolicy', 'Process', 'CurrentUser', 'LocalMachine')]
        [string]$Scope,
        [switch]$List
    )
}

<#
.SYNOPSIS
Sets the PowerShell execution policies for Windows computers.
#>
function Set-ExecutionPolicy {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [ValidateSet('AllSigned', 'Bypass', 'Default', 'RemoteSigned', 'Restricted', 'Undefined', 'Unrestricted')]
        [string]$ExecutionPolicy,
        [ValidateSet('Process', 'CurrentUser', 'LocalMachine')]
        [string]$Scope = 'LocalMachine',
        [switch]$Force
    )
}

<#
.SYNOPSIS
Converts encrypted standard strings to secure strings, or plain text when requested.
#>
function ConvertTo-SecureString {
    [CmdletBinding()]
    [OutputType([securestring])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$String,
        [switch]$AsPlainText,
        [switch]$Force,
        [byte[]]$Key
    )
}

<#
.SYNOPSIS
Converts a secure string into an encrypted standard string.
#>
function ConvertFrom-SecureString {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [securestring]$SecureString,
        [switch]$AsPlainText,
        [byte[]]$Key
    )
}

<#
.SYNOPSIS
Gets the security descriptor for a resource, such as a file or registry key.
#>
function Get-Acl {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path,
        [switch]$Audit
    )
}

<#
.SYNOPSIS
Changes the security descriptor of a specified item.
#>
function Set-Acl {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [object]$AclObject,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Gets information about the Authenticode signature for a file.
#>
function Get-AuthenticodeSignature {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$FilePath
    )
}

<#
.SYNOPSIS
Adds an Authenticode signature to a PowerShell script or other file.
#>
function Set-AuthenticodeSignature {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$FilePath,
        [Parameter(Mandatory, Position = 1)]
        [object]$Certificate,
        [string]$TimestampServer,
        [ValidateSet('SHA256', 'SHA384', 'SHA512')]
        [string]$HashAlgorithm = 'SHA256'
    )
}
