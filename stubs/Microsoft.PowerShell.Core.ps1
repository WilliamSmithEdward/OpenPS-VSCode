# Bundled OpenPS stubs for Microsoft.PowerShell.Core

<#
.SYNOPSIS
Performs an operation against each item in a collection of input objects.
.PARAMETER Process
Specifies the operation that is performed on each input object.
.PARAMETER Parallel
Runs all script blocks in parallel for each piped input object (PowerShell 7.0+).
.PARAMETER ThrottleLimit
Specifies the number of script blocks that run in parallel.
.PARAMETER MemberName
Specifies the property or method name to get or invoke on each input object.
#>
function ForEach-Object {
    [CmdletBinding()]
    [Alias('%', 'foreach')]
    param(
        [Parameter(Position = 0)]
        [scriptblock]$Process,
        [scriptblock]$Begin,
        [scriptblock]$End,
        [scriptblock]$Parallel,
        [int]$ThrottleLimit = 5,
        [string]$MemberName,
        [object[]]$ArgumentList,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [switch]$AsJob
    )
}

<#
.SYNOPSIS
Selects objects from a collection based on their property values.
.PARAMETER FilterScript
Specifies the script block that is used to filter the objects.
.PARAMETER Property
Specifies the property to filter on.
#>
function Where-Object {
    [CmdletBinding()]
    [Alias('?', 'where')]
    param(
        [Parameter(Position = 0)]
        [scriptblock]$FilterScript,
        [string]$Property,
        [Parameter(Position = 1)]
        [object]$Value,
        [switch]$EQ,
        [switch]$CEQ,
        [switch]$NE,
        [switch]$CNE,
        [switch]$GT,
        [switch]$CGT,
        [switch]$GE,
        [switch]$CGE,
        [switch]$LT,
        [switch]$CLT,
        [switch]$LE,
        [switch]$CLE,
        [switch]$Like,
        [switch]$CLike,
        [switch]$NotLike,
        [switch]$Match,
        [switch]$CMatch,
        [switch]$NotMatch,
        [switch]$Contains,
        [switch]$NotContains,
        [switch]$In,
        [switch]$NotIn,
        [switch]$Is,
        [switch]$IsNot,
        [switch]$Not,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Gets all commands installed on the computer, including cmdlets, aliases, functions, and filters.
#>
function Get-Command {
    [CmdletBinding()]
    [Alias('gcm')]
    [OutputType([System.Management.Automation.CommandInfo[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string[]]$Verb,
        [string[]]$Noun,
        [string[]]$Module,
        [ValidateSet('Alias', 'Function', 'Filter', 'Cmdlet', 'ExternalScript', 'Application', 'Script', 'Configuration', 'All')]
        [string[]]$CommandType,
        [switch]$All,
        [switch]$ListImported,
        [switch]$Syntax
    )
}

<#
.SYNOPSIS
Displays information about PowerShell commands and concepts.
#>
function Get-Help {
    [CmdletBinding()]
    [Alias('help', 'man')]
    param(
        [Parameter(Position = 0)]
        [string]$Name,
        [switch]$Detailed,
        [switch]$Full,
        [switch]$Examples,
        [string[]]$Parameter,
        [switch]$Online,
        [switch]$ShowWindow
    )
}

<#
.SYNOPSIS
Gets the modules that have been imported or that can be imported into the current session.
#>
function Get-Module {
    [CmdletBinding()]
    [Alias('gmo')]
    [OutputType([System.Management.Automation.PSModuleInfo[]])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [switch]$ListAvailable,
        [switch]$All,
        [switch]$Refresh
    )
}

<#
.SYNOPSIS
Adds modules to the current session.
#>
function Import-Module {
    [CmdletBinding()]
    [Alias('ipmo')]
    [OutputType([System.Management.Automation.PSModuleInfo])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [object[]]$FullyQualifiedName,
        [string[]]$Function,
        [string[]]$Cmdlet,
        [string[]]$Variable,
        [string[]]$Alias,
        [string]$Prefix,
        [object[]]$ArgumentList,
        [version]$MinimumVersion,
        [version]$MaximumVersion,
        [version]$RequiredVersion,
        [switch]$Force,
        [switch]$Global,
        [switch]$PassThru,
        [switch]$NoClobber,
        [switch]$DisableNameChecking,
        [switch]$SkipEditionCheck,
        [switch]$UseWindowsPowerShell,
        [ValidateSet('Local', 'Global')]
        [string]$Scope
    )
}

<#
.SYNOPSIS
Removes modules from the current session.
#>
function Remove-Module {
    [CmdletBinding()]
    [Alias('rmo')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Specifies the module members that are exported from a script module (.psm1).
#>
function Export-ModuleMember {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Function,
        [string[]]$Cmdlet,
        [string[]]$Variable,
        [string[]]$Alias
    )
}

<#
.SYNOPSIS
Creates a new dynamic module that exists only in memory.
#>
function New-Module {
    [CmdletBinding()]
    [Alias('nmo')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$ScriptBlock,
        [string]$Name,
        [string[]]$Function,
        [string[]]$Cmdlet,
        [switch]$AsCustomObject,
        [object[]]$ArgumentList
    )
}

<#
.SYNOPSIS
Runs commands on local and remote computers.
#>
function Invoke-Command {
    [CmdletBinding()]
    [Alias('icm')]
    param(
        [Parameter(Position = 0)]
        [scriptblock]$ScriptBlock,
        [string[]]$ComputerName,
        [object[]]$Session,
        [pscredential]$Credential,
        [object[]]$ArgumentList,
        [string]$FilePath,
        [switch]$AsJob,
        [int]$ThrottleLimit = 32
    )
}

<#
.SYNOPSIS
Starts a PowerShell background job.
#>
function Start-Job {
    [CmdletBinding()]
    [Alias('sajb')]
    [OutputType([System.Management.Automation.Job])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$ScriptBlock,
        [string]$Name,
        [scriptblock]$InitializationScript,
        [object[]]$ArgumentList,
        [string]$WorkingDirectory
    )
}

<#
.SYNOPSIS
Gets PowerShell background jobs that are running in the current session.
#>
function Get-Job {
    [CmdletBinding()]
    [Alias('gjb')]
    [OutputType([System.Management.Automation.Job[]])]
    param(
        [Parameter(Position = 0)]
        [int[]]$Id,
        [string[]]$Name,
        [ValidateSet('NotStarted', 'Running', 'Completed', 'Failed', 'Stopped', 'Blocked', 'Suspended', 'Disconnected')]
        [string]$State,
        [switch]$IncludeChildJob
    )
}

<#
.SYNOPSIS
Gets the results of the PowerShell background jobs in the current session.
#>
function Receive-Job {
    [CmdletBinding()]
    [Alias('rcjb')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Job,
        [switch]$Keep,
        [switch]$Wait,
        [switch]$AutoRemoveJob
    )
}

<#
.SYNOPSIS
Suppresses the command prompt until one or all of the PowerShell background jobs running in the session are complete.
#>
function Wait-Job {
    [CmdletBinding()]
    [Alias('wjb')]
    [OutputType([System.Management.Automation.Job[]])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Job,
        [int]$Timeout = -1,
        [switch]$Any
    )
}

<#
.SYNOPSIS
Deletes a PowerShell background job.
#>
function Remove-Job {
    [CmdletBinding()]
    [Alias('rjb')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Job,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Establishes and enforces coding rules in expressions, scripts, and script blocks.
#>
function Set-StrictMode {
    [CmdletBinding()]
    param(
        [ValidateSet('1.0', '2.0', '3.0', 'Latest')]
        [string]$Version,
        [switch]$Off
    )
}

<#
.SYNOPSIS
Sends output to the command line.
#>
function Out-Host {
    [CmdletBinding()]
    param(
        [switch]$Paging,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Deletes output instead of sending it down the pipeline.
#>
function Out-Null {
    [CmdletBinding()]
    param(
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Sends the output to the default formatter and to the default output cmdlet.
#>
function Out-Default {
    [CmdletBinding()]
    param(
        [switch]$Transcript,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Stops a PowerShell background job.
#>
function Stop-Job {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('spjb')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Job,
        [int[]]$Id,
        [string[]]$Name,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Starts a PowerShell thread-based background job.
#>
function Start-ThreadJob {
    [CmdletBinding()]
    [OutputType([System.Management.Automation.Job])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$ScriptBlock,
        [string]$Name,
        [scriptblock]$InitializationScript,
        [object[]]$ArgumentList,
        [int]$ThrottleLimit = 5,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Creates a persistent connection to a local or remote computer.
#>
function New-PSSession {
    [CmdletBinding()]
    [Alias('nsn')]
    param(
        [Parameter(Position = 0)]
        [string[]]$ComputerName,
        [string]$HostName,
        [pscredential]$Credential,
        [string]$ConfigurationName,
        [int]$Port,
        [switch]$UseSSL,
        [string]$Name
    )
}

<#
.SYNOPSIS
Starts an interactive session with a remote computer.
#>
function Enter-PSSession {
    [CmdletBinding()]
    [Alias('etsn')]
    param(
        [Parameter(Position = 0)]
        [string]$ComputerName,
        [object]$Session,
        [pscredential]$Credential,
        [string]$ConfigurationName
    )
}

<#
.SYNOPSIS
Ends an interactive session with a remote computer.
#>
function Exit-PSSession {
    [CmdletBinding()]
    [Alias('exsn')]
    param()
}

<#
.SYNOPSIS
Gets the PowerShell sessions on local and remote computers.
#>
function Get-PSSession {
    [CmdletBinding()]
    [Alias('gsn')]
    param(
        [Parameter(Position = 0)]
        [string[]]$ComputerName,
        [int[]]$Id,
        [string[]]$Name
    )
}

<#
.SYNOPSIS
Closes one or more PowerShell sessions.
#>
function Remove-PSSession {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('rsn')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Session,
        [int[]]$Id,
        [string[]]$Name
    )
}

<#
.SYNOPSIS
Gets a list of the commands entered during the current session.
#>
function Get-History {
    [CmdletBinding()]
    [Alias('h', 'ghy')]
    param(
        [Parameter(Position = 0)]
        [long[]]$Id,
        [Parameter(Position = 1)]
        [int]$Count
    )
}

<#
.SYNOPSIS
Deletes entries from the command history.
#>
function Clear-History {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('clhy')]
    param(
        [Parameter(Position = 0)]
        [int[]]$Id,
        [int]$Count,
        [switch]$Newest
    )
}

<#
.SYNOPSIS
Updates a module manifest file.
#>
function Update-ModuleManifest {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [version]$ModuleVersion,
        [string]$Author,
        [string]$CompanyName,
        [string]$Copyright,
        [string]$Description,
        [string]$RootModule,
        [string[]]$FunctionsToExport,
        [string[]]$CmdletsToExport,
        [string[]]$VariablesToExport,
        [string[]]$AliasesToExport,
        [object[]]$RequiredModules,
        [string[]]$Tags,
        [string]$ReleaseNotes,
        [uri]$ProjectUri,
        [uri]$LicenseUri,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Creates a new PowerShell module manifest (`.psd1`) file.
#>
function New-ModuleManifest {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [string]$RootModule,
        [version]$ModuleVersion,
        [guid]$Guid,
        [string]$Author,
        [string]$CompanyName,
        [string]$Copyright,
        [string]$Description,
        [version]$PowerShellVersion,
        [ValidateSet('Desktop', 'Core')]
        [string[]]$CompatiblePSEditions,
        [string[]]$FunctionsToExport,
        [string[]]$CmdletsToExport,
        [string[]]$VariablesToExport,
        [string[]]$AliasesToExport,
        [object[]]$RequiredModules,
        [string[]]$Tags,
        [uri]$ProjectUri,
        [uri]$LicenseUri,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Verifies that a module manifest file accurately describes the contents of a module.
#>
function Test-ModuleManifest {
    [CmdletBinding()]
    [OutputType([psmoduleinfo])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Path
    )
}

<#
.SYNOPSIS
Clears the display in the host program.
#>
function Clear-Host {
    [CmdletBinding()]
    [Alias('cls', 'clear')]
    param()
}

<#
.SYNOPSIS
Runs commands from the session history.
#>
function Invoke-History {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ihy', 'r')]
    param(
        [Parameter(Position = 0)]
        [string]$Id
    )
}

<#
.SYNOPSIS
Appends entries to the session history.
#>
function Add-History {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0, ValueFromPipeline)]
        [psobject[]]$InputObject,
        [switch]$Passthru
    )
}
