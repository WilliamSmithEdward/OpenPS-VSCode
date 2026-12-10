# Bundled OpenPS stubs for Microsoft.PowerShell.Management

<#
.SYNOPSIS
Gets the items and child items in one or more specified locations.
.PARAMETER Path
Specifies a path to one or more locations. Wildcards are accepted.
.PARAMETER Filter
Specifies a filter to qualify the Path parameter.
.PARAMETER Recurse
Gets the items in the specified locations and in all child items of the locations.
#>
function Get-ChildItem {
    [CmdletBinding()]
    [Alias('gci', 'ls', 'dir')]
    [OutputType([System.IO.FileInfo[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path = '.',
        [Parameter(Position = 1)]
        [string]$Filter,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [string[]]$Include,
        [string[]]$Exclude,
        [switch]$Recurse,
        [int]$Depth,
        [switch]$Force,
        [switch]$Name,
        [switch]$File,
        [switch]$Directory,
        [switch]$Hidden
    )
}

<#
.SYNOPSIS
Gets the item at the specified location.
#>
function Get-Item {
    [CmdletBinding()]
    [Alias('gi')]
    [OutputType([System.IO.FileInfo])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [string]$Filter,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Changes the value of an item to the value specified in the command.
#>
function Set-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('si')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Position = 1)]
        [object]$Value,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Creates a new item such as a file, directory, or symbolic link.
#>
function New-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ni')]
    [OutputType([System.IO.FileInfo])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path,
        [string]$Name,
        [Alias('Type')]
        [ValidateSet('File', 'Directory', 'SymbolicLink', 'Junction', 'HardLink')]
        [string]$ItemType,
        [object]$Value,
        [string]$Target,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Deletes files, folders, registry keys, and other items.
#>
function Remove-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ri', 'rm', 'rmdir', 'del', 'erase', 'rd')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [string]$Filter,
        [string[]]$Include,
        [string[]]$Exclude,
        [switch]$Recurse,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Copies an item from one location to another.
#>
function Copy-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('cpi', 'cp', 'copy')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Position = 1)]
        [string]$Destination,
        [string[]]$LiteralPath,
        [string]$Filter,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$Container
    )
}

<#
.SYNOPSIS
Moves an item from one location to another.
#>
function Move-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('mi', 'mv', 'move')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Position = 1)]
        [string]$Destination,
        [string[]]$LiteralPath,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Renames an item in a PowerShell provider namespace.
#>
function Rename-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('rni', 'ren')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string]$NewName,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Determines whether all elements of a path exist.
#>
function Test-Path {
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [ValidateSet('Any', 'Container', 'Leaf')]
        [string]$PathType = 'Any',
        [switch]$IsValid,
        [string]$Filter
    )
}

<#
.SYNOPSIS
Resolves the wildcard characters in a path and displays the path contents.
#>
function Resolve-Path {
    [CmdletBinding()]
    [Alias('rvpa')]
    [OutputType([System.Management.Automation.PathInfo[]])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [switch]$Relative
    )
}

<#
.SYNOPSIS
Combines a path and one or more child paths into a single path.
#>
function Join-Path {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string]$ChildPath,
        [Parameter(Position = 2)]
        [string[]]$AdditionalChildPath,
        [switch]$Resolve
    )
}

<#
.SYNOPSIS
Returns the specified part of a path.
#>
function Split-Path {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [switch]$Parent,
        [switch]$Leaf,
        [switch]$LeafBase,
        [switch]$Extension,
        [switch]$Qualifier,
        [switch]$NoQualifier,
        [switch]$IsAbsolute,
        [switch]$Resolve
    )
}

<#
.SYNOPSIS
Gets the content of the item at the specified location.
#>
function Get-Content {
    [CmdletBinding()]
    [Alias('gc', 'cat', 'type')]
    [OutputType([string[]])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [switch]$Raw,
        [string]$Delimiter,
        [long]$ReadCount = 1,
        [Alias('First', 'Head')]
        [long]$TotalCount,
        [Alias('Last')]
        [int]$Tail,
        [switch]$Wait,
        [string]$Filter,
        [string[]]$Include,
        [string[]]$Exclude,
        [switch]$Force,
        [ValidateSet('utf8', 'utf8NoBOM', 'utf8BOM', 'ascii', 'unicode', 'utf32', 'oem')]
        [string]$Encoding,
        [switch]$AsByteStream
    )
}

<#
.SYNOPSIS
Writes new content or replaces the content in a file.
#>
function Set-Content {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('sc')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1, ValueFromPipeline)]
        [object[]]$Value,
        [string[]]$LiteralPath,
        [ValidateSet('utf8', 'utf8NoBOM', 'utf8BOM', 'ascii', 'unicode', 'utf32', 'oem')]
        [string]$Encoding,
        [switch]$NoNewline,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Adds content to the specified items, such as adding words to a file.
#>
function Add-Content {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ac')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1, ValueFromPipeline)]
        [object[]]$Value,
        [string[]]$LiteralPath,
        [ValidateSet('utf8', 'utf8NoBOM', 'utf8BOM', 'ascii', 'unicode', 'utf32', 'oem')]
        [string]$Encoding,
        [switch]$NoNewline,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Deletes the contents of an item without deleting the item itself.
#>
function Clear-Content {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('clc')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Gets information about the current working location.
#>
function Get-Location {
    [CmdletBinding()]
    [Alias('gl', 'pwd')]
    [OutputType([System.Management.Automation.PathInfo])]
    param(
        [string[]]$PSProvider,
        [string[]]$PSDrive,
        [switch]$Stack
    )
}

<#
.SYNOPSIS
Sets the current working location to a specified location.
#>
function Set-Location {
    [CmdletBinding()]
    [Alias('sl', 'cd', 'chdir')]
    param(
        [Parameter(Position = 0)]
        [string]$Path,
        [string]$LiteralPath,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Adds the current location to the top of a location stack.
#>
function Push-Location {
    [CmdletBinding()]
    [Alias('pushd')]
    param(
        [Parameter(Position = 0)]
        [string]$Path,
        [string]$StackName,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Changes the current location to the location most recently pushed onto the stack.
#>
function Pop-Location {
    [CmdletBinding()]
    [Alias('popd')]
    param(
        [string]$StackName,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Gets the processes that are running on the local computer.
#>
function Get-Process {
    [CmdletBinding()]
    [Alias('gps', 'ps')]
    [OutputType([System.Diagnostics.Process[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [int[]]$Id,
        [switch]$IncludeUserName,
        [switch]$FileVersionInfo,
        [switch]$Module
    )
}

<#
.SYNOPSIS
Stops one or more running processes.
#>
function Stop-Process {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('spps', 'kill')]
    param(
        [Parameter(Position = 0)]
        [int[]]$Id,
        [string[]]$Name,
        [Parameter(ValueFromPipeline)]
        [System.Diagnostics.Process[]]$InputObject,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Starts one or more processes on the local computer.
#>
function Start-Process {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('saps', 'start')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$FilePath,
        [Parameter(Position = 1)]
        [string[]]$ArgumentList,
        [string]$WorkingDirectory,
        [pscredential]$Credential,
        [string]$RedirectStandardOutput,
        [string]$RedirectStandardError,
        [string]$RedirectStandardInput,
        [switch]$UseNewEnvironment,
        [hashtable]$Environment,
        [switch]$NoNewWindow,
        [switch]$Wait,
        [switch]$PassThru,
        [ValidateSet('Normal', 'Hidden', 'Minimized', 'Maximized')]
        [string]$WindowStyle = 'Normal',
        [string]$Verb
    )
}

<#
.SYNOPSIS
Gets the services on the computer.
#>
function Get-Service {
    [CmdletBinding()]
    [Alias('gsv')]
    [OutputType([System.ServiceProcess.ServiceController[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string[]]$DisplayName,
        [string[]]$Include,
        [string[]]$Exclude,
        [switch]$DependentServices,
        [switch]$RequiredServices
    )
}

<#
.SYNOPSIS
Starts one or more stopped services.
#>
function Start-Service {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('sasv')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Stops one or more running services.
#>
function Stop-Service {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('spsv')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Stops and then starts one or more services.
#>
function Restart-Service {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Sends ICMP echo request packets, or pings, to one or more computers.
#>
function Test-Connection {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [Alias('ComputerName')]
        [string[]]$TargetName,
        [int]$Count = 4,
        [int]$TimeoutSeconds = 5,
        [int]$TcpPort,
        [switch]$Quiet
    )
}

<#
.SYNOPSIS
Gets the current time zone or a list of available time zones.
#>
function Get-TimeZone {
    [CmdletBinding()]
    param(
        [string[]]$Id,
        [string[]]$Name,
        [switch]$ListAvailable
    )
}

<#
.SYNOPSIS
Gets the properties of a specified item, such as registry values or file properties.
#>
function Get-ItemProperty {
    [CmdletBinding()]
    [Alias('gp')]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Position = 1)]
        [string[]]$Name,
        [string[]]$LiteralPath
    )
}

<#
.SYNOPSIS
Gets the value for one or more properties of a specified item.
#>
function Get-ItemPropertyValue {
    [CmdletBinding()]
    [Alias('gpv')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string[]]$Name,
        [string[]]$LiteralPath
    )
}

<#
.SYNOPSIS
Creates or changes the value of a property of an item.
#>
function Set-ItemProperty {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('sp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Position = 1)]
        [string]$Name,
        [Parameter(Position = 2)]
        [object]$Value,
        [string[]]$LiteralPath,
        [switch]$PassThru,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Creates a new property for an item and sets its value.
#>
function New-ItemProperty {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string]$Name,
        [object]$Value,
        [ValidateSet('String', 'ExpandString', 'Binary', 'DWord', 'MultiString', 'QWord', 'Unknown')]
        [string]$PropertyType,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Deletes the property and its value from an item.
#>
function Remove-ItemProperty {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('rp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string[]]$Name,
        [string[]]$LiteralPath,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Gets the current Windows or cross-platform clipboard entry.
#>
function Get-Clipboard {
    [CmdletBinding()]
    [Alias('gcb')]
    [OutputType([string[]])]
    param(
        [switch]$Raw
    )
}

<#
.SYNOPSIS
Sets the current clipboard entry.
#>
function Set-Clipboard {
    [CmdletBinding()]
    [Alias('scb')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Value,
        [switch]$Append,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Creates a temporary file in the user temporary directory.
#>
function New-TemporaryFile {
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([System.IO.FileInfo])]
    param()
}

<#
.SYNOPSIS
Converts a path from a PowerShell path to a PowerShell provider path.
#>
function Convert-Path {
    [CmdletBinding()]
    [Alias('cvpa')]
    [OutputType([string[]])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath
    )
}

<#
.SYNOPSIS
Creates temporary and persistent mapped network drives and PowerShell drives.
#>
function New-PSDrive {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ndr')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [string]$PSProvider,
        [Parameter(Mandatory, Position = 2)]
        [string]$Root,
        [string]$Description,
        [pscredential]$Credential,
        [switch]$Persist,
        [ValidateSet('Global', 'Local', 'Script')]
        [string]$Scope
    )
}

<#
.SYNOPSIS
Gets the drives in the current session.
#>
function Get-PSDrive {
    [CmdletBinding()]
    [Alias('gdr')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string[]]$PSProvider,
        [ValidateSet('Global', 'Local', 'Script')]
        [string]$Scope
    )
}

<#
.SYNOPSIS
Deletes temporary PowerShell drives and disconnects mapped network drives.
#>
function Remove-PSDrive {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('rdr')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Name,
        [string[]]$PSProvider,
        [ValidateSet('Global', 'Local', 'Script')]
        [string]$Scope,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Waits for processes to be stopped before accepting more input.
#>
function Wait-Process {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [int[]]$Id,
        [Parameter(ValueFromPipeline)]
        [System.Diagnostics.Process[]]$InputObject,
        [int]$Timeout
    )
}

<#
.SYNOPSIS
Clears the contents of an item, but does not delete the item.
#>
function Clear-Item {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('cli')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [string]$Filter,
        [string[]]$Include,
        [string[]]$Exclude,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Starts, stops, and suspends a service, and changes its properties.
#>
function Set-Service {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Name,
        [string]$DisplayName,
        [string]$Description,
        [ValidateSet('Automatic', 'AutomaticDelayedStart', 'Boot', 'Disabled', 'InvalidValue', 'Manual', 'System')]
        [string]$StartupType,
        [ValidateSet('Running', 'Stopped', 'Paused')]
        [string]$Status,
        [pscredential]$Credential,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Gets information about the specified PowerShell provider.
#>
function Get-PSProvider {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$PSProvider
    )
}

<#
.SYNOPSIS
Clears the value of a property but does not delete the property.
#>
function Clear-ItemProperty {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('clp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [Parameter(Mandatory, Position = 1)]
        [string[]]$Name,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [switch]$Force,
        [switch]$PassThru
    )
}
