# Bundled OpenPS stubs for Microsoft.PowerShell.Utility

<#
.SYNOPSIS
Sends the specified objects to the next command in the pipeline.
#>
function Write-Output {
    [CmdletBinding()]
    [Alias('echo', 'write')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [psobject[]]$InputObject,
        [switch]$NoEnumerate
    )
}

<#
.SYNOPSIS
Writes customized output to a host.
#>
function Write-Host {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0, ValueFromPipeline)]
        [object]$Object,
        [switch]$NoNewline,
        [object]$Separator = ' ',
        [ValidateSet('Black', 'DarkBlue', 'DarkGreen', 'DarkCyan', 'DarkRed', 'DarkMagenta', 'DarkYellow', 'Gray', 'DarkGray', 'Blue', 'Green', 'Cyan', 'Red', 'Magenta', 'Yellow', 'White')]
        [string]$ForegroundColor,
        [ValidateSet('Black', 'DarkBlue', 'DarkGreen', 'DarkCyan', 'DarkRed', 'DarkMagenta', 'DarkYellow', 'Gray', 'DarkGray', 'Blue', 'Green', 'Cyan', 'Red', 'Magenta', 'Yellow', 'White')]
        [string]$BackgroundColor
    )
}

<#
.SYNOPSIS
Writes text to the verbose message stream.
#>
function Write-Verbose {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Message
    )
}

<#
.SYNOPSIS
Writes a warning message.
#>
function Write-Warning {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Message
    )
}

<#
.SYNOPSIS
Writes an object to the error stream.
#>
function Write-Error {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Message,
        [System.Exception]$Exception,
        [string]$ErrorId,
        [ValidateSet('NotSpecified', 'OpenError', 'CloseError', 'InvalidOperation', 'InvalidArgument', 'InvalidData', 'ObjectNotFound', 'PermissionDenied', 'ResourceUnavailable')]
        [string]$Category = 'NotSpecified',
        [object]$TargetObject
    )
}

<#
.SYNOPSIS
Writes a debug message to the console.
#>
function Write-Debug {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Message
    )
}

<#
.SYNOPSIS
Specifies how PowerShell handles information stream data.
#>
function Write-Information {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [object]$MessageData,
        [string[]]$Tags
    )
}

<#
.SYNOPSIS
Displays a progress bar within a PowerShell command window.
#>
function Write-Progress {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Activity,
        [Parameter(Position = 1)]
        [string]$Status,
        [int]$Id = 0,
        [int]$PercentComplete = -1,
        [int]$SecondsRemaining = -1,
        [string]$CurrentOperation,
        [int]$ParentId = -1,
        [switch]$Completed
    )
}

<#
.SYNOPSIS
Selects objects or object properties.
#>
function Select-Object {
    [CmdletBinding()]
    [Alias('select')]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [string[]]$ExcludeProperty,
        [string]$ExpandProperty,
        [switch]$Unique,
        [switch]$Wait,
        [int]$First,
        [int]$Last,
        [int]$Skip,
        [int]$SkipLast,
        [int[]]$Index,
        [int[]]$SkipIndex,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Sorts objects by property values.
#>
function Sort-Object {
    [CmdletBinding()]
    [Alias('sort')]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [switch]$Descending,
        [switch]$Unique,
        [switch]$CaseSensitive,
        [switch]$Stable,
        [int]$Top,
        [int]$Bottom,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Groups objects that contain the same value for specified properties.
#>
function Group-Object {
    [CmdletBinding()]
    [Alias('group')]
    [OutputType([groupinfo[]])]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [switch]$NoElement,
        [switch]$AsHashTable,
        [switch]$AsString,
        [switch]$CaseSensitive,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Calculates the numeric properties of objects, and the characters, words, and lines in string objects.
#>
function Measure-Object {
    [CmdletBinding()]
    [Alias('measure')]
    [OutputType([genericmeasureinfo])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Property,
        [switch]$Sum,
        [switch]$Average,
        [switch]$Maximum,
        [switch]$Minimum,
        [switch]$StandardDeviation,
        [switch]$Line,
        [switch]$Word,
        [switch]$Character,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Compares two sets of objects.
#>
function Compare-Object {
    [CmdletBinding()]
    [Alias('compare', 'diff')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [psobject[]]$ReferenceObject,
        [Parameter(Mandatory, Position = 1)]
        [psobject[]]$DifferenceObject,
        [object[]]$Property,
        [switch]$IncludeEqual,
        [switch]$ExcludeDifferent,
        [switch]$PassThru,
        [switch]$CaseSensitive
    )
}

<#
.SYNOPSIS
Saves command output in a file or variable and also sends it down the pipeline.
#>
function Tee-Object {
    [CmdletBinding()]
    [Alias('tee')]
    param(
        [Parameter(Position = 0)]
        [string]$FilePath,
        [string]$Variable,
        [switch]$Append,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Creates an instance of a .NET Framework or COM object.
#>
function New-Object {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$TypeName,
        [Parameter(Position = 1)]
        [object[]]$ArgumentList,
        [hashtable]$Property,
        [string]$ComObject
    )
}

<#
.SYNOPSIS
Adds custom properties and methods to an instance of a PowerShell object.
#>
function Add-Member {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [ValidateSet('NoteProperty', 'AliasProperty', 'ScriptProperty', 'ScriptMethod', 'CodeProperty', 'CodeMethod')]
        [string]$MemberType,
        [Parameter(Mandatory, Position = 1)]
        [string]$Name,
        [Parameter(Position = 2)]
        [object]$Value,
        [object]$SecondValue,
        [switch]$Force,
        [switch]$PassThru,
        [Parameter(Mandatory, ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Gets the properties and methods of objects.
#>
function Get-Member {
    [CmdletBinding()]
    [Alias('gm')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [ValidateSet('All', 'Property', 'Method', 'NoteProperty', 'ScriptProperty', 'ScriptMethod', 'Properties', 'Methods')]
        [string]$MemberType = 'All',
        [switch]$Static,
        [switch]$Force,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Formats the output as a table.
#>
function Format-Table {
    [CmdletBinding()]
    [Alias('ft')]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [switch]$AutoSize,
        [switch]$Wrap,
        [switch]$HideTableHeaders,
        [object]$GroupBy,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Formats the output as a list of properties in which each property appears on a new line.
#>
function Format-List {
    [CmdletBinding()]
    [Alias('fl')]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [object]$GroupBy,
        [switch]$Force,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Formats objects as a wide table that displays only one property of each object.
#>
function Format-Wide {
    [CmdletBinding()]
    [Alias('fw')]
    param(
        [Parameter(Position = 0)]
        [object]$Property,
        [int]$Column,
        [switch]$AutoSize,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Converts input objects to a string.
#>
function Out-String {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [switch]$Stream,
        [int]$Width,
        [switch]$NoNewline,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Sends output to a file.
#>
function Out-File {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$FilePath,
        [ValidateSet('utf8', 'utf8NoBOM', 'utf8BOM', 'ascii', 'unicode', 'utf32', 'oem')]
        [string]$Encoding = 'utf8NoBOM',
        [switch]$Append,
        [switch]$Force,
        [switch]$NoClobber,
        [switch]$NoNewline,
        [int]$Width,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Converts an object to a JSON-formatted string.
#>
function ConvertTo-Json {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object]$InputObject,
        [int]$Depth = 2,
        [switch]$Compress,
        [switch]$EnumsAsStrings,
        [switch]$AsArray
    )
}

<#
.SYNOPSIS
Converts a JSON-formatted string to a custom object or a hash table.
#>
function ConvertFrom-Json {
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$InputObject,
        [switch]$AsHashtable,
        [int]$Depth = 1024,
        [switch]$NoEnumerate
    )
}

<#
.SYNOPSIS
Tests whether a string is a valid JSON document.
#>
function Test-Json {
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Json,
        [string]$Schema,
        [string]$SchemaFile
    )
}

<#
.SYNOPSIS
Converts objects into a series of character-separated value (CSV) strings.
#>
function ConvertTo-Csv {
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [Parameter(Mandatory, ValueFromPipeline)]
        [psobject]$InputObject,
        [char]$Delimiter = ',',
        [switch]$UseCulture,
        [switch]$NoTypeInformation,
        [ValidateSet('Never', 'Always', 'AsNeeded')]
        [string]$UseQuotes,
        [string[]]$QuoteFields
    )
}

<#
.SYNOPSIS
Converts object properties in CSV format into CSV versions of the original objects.
#>
function ConvertFrom-Csv {
    [CmdletBinding()]
    [OutputType([pscustomobject[]])]
    param(
        [Parameter(Mandatory, ValueFromPipeline)]
        [string[]]$InputObject,
        [char]$Delimiter = ',',
        [string[]]$Header
    )
}

<#
.SYNOPSIS
Creates table-like custom objects from the items in a CSV file.
#>
function Import-Csv {
    [CmdletBinding()]
    [Alias('ipcsv')]
    [OutputType([pscustomobject[]])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [char]$Delimiter = ',',
        [string[]]$Header,
        [string]$Encoding
    )
}

<#
.SYNOPSIS
Converts objects into a series of CSV strings and saves the strings to a file.
#>
function Export-Csv {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('epcsv')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [string]$LiteralPath,
        [Parameter(Mandatory, ValueFromPipeline)]
        [psobject]$InputObject,
        [char]$Delimiter = ',',
        [switch]$UseCulture,
        [switch]$Append,
        [switch]$Force,
        [switch]$NoTypeInformation,
        [ValidateSet('Never', 'Always', 'AsNeeded')]
        [string]$UseQuotes,
        [string[]]$QuoteFields,
        [string]$Encoding
    )
}

<#
.SYNOPSIS
Finds text in strings and files.
#>
function Select-String {
    [CmdletBinding()]
    [Alias('sls')]
    [OutputType([matchinfo[]])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Pattern,
        [Parameter(Position = 1)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [switch]$SimpleMatch,
        [switch]$CaseSensitive,
        [switch]$NotMatch,
        [switch]$Quiet,
        [switch]$Raw,
        [switch]$List,
        [switch]$AllMatches,
        [string]$Encoding,
        [int[]]$Context
    )
}

<#
.SYNOPSIS
Sends an HTTP or HTTPS request to a RESTful web service and parses the response.
#>
function Invoke-RestMethod {
    [CmdletBinding()]
    [Alias('irm')]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [uri]$Uri,
        [ValidateSet('Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options')]
        [string]$Method = 'Get',
        [hashtable]$Headers,
        [object]$Body,
        [hashtable]$Form,
        [string]$InFile,
        [string]$ContentType,
        [string]$UserAgent,
        [string]$OutFile,
        [int]$TimeoutSec,
        [uri]$Proxy,
        [pscredential]$ProxyCredential,
        [string]$SessionVariable,
        [object]$WebSession,
        [string]$ResponseHeadersVariable,
        [string]$StatusCodeVariable,
        [switch]$UseDefaultCredentials,
        [pscredential]$Credential,
        [ValidateSet('None', 'Basic', 'Bearer', 'OAuth')]
        [string]$Authentication,
        [securestring]$Token,
        [switch]$SkipCertificateCheck,
        [switch]$SkipHttpErrorCheck,
        [switch]$SkipHeaderValidation,
        [int]$RetryIntervalSec,
        [int]$MaximumRetryCount,
        [int]$MaximumRedirection
    )
}

<#
.SYNOPSIS
Gets content from a web page on the internet.
#>
function Invoke-WebRequest {
    [CmdletBinding()]
    [Alias('iwr', 'curl', 'wget')]
    [OutputType([webresponseobject])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [uri]$Uri,
        [ValidateSet('Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options')]
        [string]$Method = 'Get',
        [hashtable]$Headers,
        [object]$Body,
        [hashtable]$Form,
        [string]$InFile,
        [string]$ContentType,
        [string]$UserAgent,
        [string]$OutFile,
        [int]$TimeoutSec,
        [uri]$Proxy,
        [pscredential]$ProxyCredential,
        [string]$SessionVariable,
        [object]$WebSession,
        [string]$ResponseHeadersVariable,
        [string]$StatusCodeVariable,
        [switch]$UseDefaultCredentials,
        [pscredential]$Credential,
        [ValidateSet('None', 'Basic', 'Bearer', 'OAuth')]
        [string]$Authentication,
        [securestring]$Token,
        [switch]$UseBasicParsing,
        [switch]$SkipCertificateCheck,
        [switch]$SkipHttpErrorCheck,
        [switch]$SkipHeaderValidation,
        [int]$RetryIntervalSec,
        [int]$MaximumRetryCount,
        [int]$MaximumRedirection
    )
}

<#
.SYNOPSIS
Gets the current date and time.
#>
function Get-Date {
    [CmdletBinding()]
    [OutputType([datetime])]
    param(
        [Parameter(Position = 0)]
        [datetime]$Date,
        [int]$Year,
        [int]$Month,
        [int]$Day,
        [int]$Hour,
        [int]$Minute,
        [int]$Second,
        [string]$Format,
        [string]$UFormat,
        [switch]$AsUTC
    )
}

<#
.SYNOPSIS
Suspends the activity in a script or session for the specified period of time.
#>
function Start-Sleep {
    [CmdletBinding()]
    [Alias('sleep')]
    param(
        [Parameter(Position = 0)]
        [double]$Seconds,
        [int]$Milliseconds,
        [timespan]$Duration
    )
}

<#
.SYNOPSIS
Gets a random number, or selects objects randomly from a collection.
#>
function Get-Random {
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [int]$Minimum = 0,
        [Parameter(Position = 0)]
        [int]$Maximum,
        [int]$Count = 1,
        [int]$SetSeed,
        [Parameter(ValueFromPipeline)]
        [object[]]$InputObject,
        [switch]$Shuffle
    )
}

<#
.SYNOPSIS
Returns unique items from a sorted list.
#>
function Get-Unique {
    [CmdletBinding()]
    [Alias('gu')]
    param(
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [switch]$AsString,
        [switch]$OnType,
        [switch]$CaseInsensitive
    )
}

<#
.SYNOPSIS
Measures the time it takes to run script blocks and cmdlets.
#>
function Measure-Command {
    [CmdletBinding()]
    [OutputType([timespan])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Expression,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Combines objects from the pipeline into a single string.
#>
function Join-String {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(ValueFromPipeline)]
        [psobject[]]$InputObject,
        [Parameter(Position = 0)]
        [object]$Property,
        [Parameter(Position = 1)]
        [string]$Separator = '',
        [string]$OutputPrefix,
        [string]$OutputSuffix,
        [switch]$SingleQuote,
        [switch]$DoubleQuote,
        [string]$FormatString
    )
}

<#
.SYNOPSIS
Computes the hash value for a file by using a specified hash algorithm.
#>
function Get-FileHash {
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [ValidateSet('SHA1', 'SHA256', 'SHA384', 'SHA512', 'MD5')]
        [string]$Algorithm = 'SHA256'
    )
}

<#
.SYNOPSIS
Reads a line of input from the console.
#>
function Read-Host {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Position = 0)]
        [object]$Prompt,
        [switch]$AsSecureString,
        [switch]$MaskInput
    )
}

<#
.SYNOPSIS
Gets the variables in the current console.
#>
function Get-Variable {
    [CmdletBinding()]
    [Alias('gv')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [switch]$ValueOnly,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope
    )
}

<#
.SYNOPSIS
Sets the value of a variable and creates the variable if it does not exist.
#>
function Set-Variable {
    [CmdletBinding()]
    [Alias('sv', 'set')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [Parameter(Position = 1)]
        [object]$Value,
        [string]$Description,
        [ValidateSet('None', 'ReadOnly', 'Constant', 'Private', 'AllScope')]
        [string]$Option,
        [ValidateSet('Public', 'Private')]
        [string]$Visibility,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$PassThru,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Creates a new variable.
#>
function New-Variable {
    [CmdletBinding()]
    [Alias('nv')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Position = 1)]
        [object]$Value,
        [string]$Description,
        [ValidateSet('None', 'ReadOnly', 'Constant', 'Private', 'AllScope')]
        [string]$Option,
        [ValidateSet('Public', 'Private')]
        [string]$Visibility,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$PassThru,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Deletes a variable and its value.
#>
function Remove-Variable {
    [CmdletBinding()]
    [Alias('rv')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Deletes the value of a variable.
#>
function Clear-Variable {
    [CmdletBinding()]
    [Alias('clv')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Gets the aliases for the current session.
#>
function Get-Alias {
    [CmdletBinding()]
    [Alias('gal')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Name,
        [string[]]$Definition
    )
}

<#
.SYNOPSIS
Creates or changes an alias for a cmdlet or other command element in the current session.
#>
function Set-Alias {
    [CmdletBinding()]
    [Alias('sal')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [string]$Value,
        [string]$Description,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Creates a new alias.
#>
function New-Alias {
    [CmdletBinding()]
    [Alias('nal')]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [string]$Value,
        [string]$Description,
        [switch]$Force,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Runs commands or expressions on the local computer.
#>
function Invoke-Expression {
    [CmdletBinding()]
    [Alias('iex')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$Command
    )
}

<#
.SYNOPSIS
Creates a TimeSpan object.
#>
function New-TimeSpan {
    [CmdletBinding()]
    [OutputType([timespan])]
    param(
        [Parameter(Position = 0)]
        [datetime]$Start,
        [Parameter(Position = 1)]
        [datetime]$End,
        [int]$Days,
        [int]$Hours,
        [int]$Minutes,
        [int]$Seconds,
        [int]$Milliseconds
    )
}

<#
.SYNOPSIS
Creates a globally unique identifier (GUID).
#>
function New-Guid {
    [CmdletBinding()]
    [OutputType([guid])]
    param()
}

<#
.SYNOPSIS
Imports values from a `.psd1` file without having its contents evaluated as arbitrary code.
#>
function Import-PowerShellDataFile {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Path,
        [string[]]$LiteralPath,
        [switch]$SkipLimitCheck
    )
}

<#
.SYNOPSIS
Imports a CLIXML file and creates corresponding objects in PowerShell.
#>
function Import-Clixml {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath
    )
}

<#
.SYNOPSIS
Creates an XML-based representation of an object or objects and stores it in a file.
#>
function Export-Clixml {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Path,
        [Parameter(Mandatory, ValueFromPipeline)]
        [psobject]$InputObject,
        [int]$Depth = 2,
        [switch]$Force,
        [switch]$NoClobber,
        [string]$Encoding
    )
}

<#
.SYNOPSIS
Gets and displays the most recent error messages in the current session (PowerShell 7.0+).
#>
function Get-Error {
    [CmdletBinding()]
    [OutputType([errorrecord])]
    param(
        [Parameter(Position = 0)]
        [int]$Newest = 1,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}

<#
.SYNOPSIS
Removes an alias from the current session.
#>
function Remove-Alias {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [ValidateSet('Global', 'Local', 'Script', 'Private')]
        [string]$Scope,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Converts a string containing one or more key and value pairs to a hash table.
#>
function ConvertFrom-StringData {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string]$StringData,
        [char]$Delimiter = '='
    )
}

<#
.SYNOPSIS
Imports language-specific data into scripts and functions based on the UI culture.
#>
function Import-LocalizedData {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$BindingVariable,
        [string]$UICulture,
        [string]$BaseDirectory,
        [string]$FileName,
        [string[]]$SupportedCommand
    )
}

<#
.SYNOPSIS
Unblocks files that were downloaded from the internet.
#>
function Unblock-File {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [string[]]$Path,
        [string[]]$LiteralPath
    )
}

<#
.SYNOPSIS
Stops a script in the debugger before running the next statement in the script.
#>
function Wait-Debugger {
    [CmdletBinding()]
    param()
}

<#
.SYNOPSIS
Finds text in an XML string or document.
#>
function Select-Xml {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$XPath,
        [string[]]$Path,
        [string[]]$LiteralPath,
        [string[]]$Content,
        [xml[]]$Xml,
        [hashtable]$Namespace
    )
}

<#
.SYNOPSIS
Converts .NET objects into HTML that can be displayed in a Web browser.
#>
function ConvertTo-Html {
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [string]$Title,
        [string[]]$Head,
        [string[]]$Body,
        [string[]]$PreContent,
        [string[]]$PostContent,
        [uri]$CssUri,
        [ValidateSet('Table', 'List')]
        [string]$As = 'Table',
        [switch]$Fragment
    )
}

<#
.SYNOPSIS
Sets a breakpoint on a line, command, or variable.
#>
function Set-PSBreakpoint {
    [CmdletBinding()]
    [Alias('sbp')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Script,
        [Parameter(Position = 1)]
        [int[]]$Line,
        [int]$Column,
        [string[]]$Command,
        [string[]]$Variable,
        [ValidateSet('Read', 'Write', 'ReadWrite')]
        [string]$Mode = 'Write',
        [scriptblock]$Action
    )
}

<#
.SYNOPSIS
Gets the breakpoints that are set in the current session.
#>
function Get-PSBreakpoint {
    [CmdletBinding()]
    [Alias('gbp')]
    param(
        [Parameter(Position = 0)]
        [int[]]$Id,
        [string[]]$Script,
        [string[]]$Variable,
        [string[]]$Command
    )
}

<#
.SYNOPSIS
Deletes breakpoints from the current console.
#>
function Remove-PSBreakpoint {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('rbp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Breakpoint,
        [int[]]$Id
    )
}

<#
.SYNOPSIS
Displays the current call stack.
#>
function Get-PSCallStack {
    [CmdletBinding()]
    [Alias('gcs')]
    param()
}

<#
.SYNOPSIS
Subscribes to the events that are generated by a .NET object.
#>
function Register-ObjectEvent {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [psobject]$InputObject,
        [Parameter(Mandatory, Position = 1)]
        [string]$EventName,
        [Parameter(Position = 2)]
        [string]$SourceIdentifier,
        [scriptblock]$Action,
        [psobject]$MessageData,
        [switch]$SupportEvent,
        [switch]$Forward,
        [int]$MaxTriggerCount
    )
}

<#
.SYNOPSIS
Cancels an event subscription.
#>
function Unregister-Event {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$SourceIdentifier,
        [int]$SubscriptionId,
        [switch]$Force
    )
}

<#
.SYNOPSIS
Gets approved PowerShell verbs.
#>
function Get-Verb {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Verb,
        [ValidateSet('Common', 'Communications', 'Data', 'Diagnostic', 'Lifecycle', 'Other', 'Security')]
        [string[]]$Group
    )
}

<#
.SYNOPSIS
Gets the current culture set in the operating system.
#>
function Get-Culture {
    [CmdletBinding()]
    [OutputType([cultureinfo])]
    param()
}

<#
.SYNOPSIS
Gets the current UI culture settings in the operating system.
#>
function Get-UICulture {
    [CmdletBinding()]
    [OutputType([cultureinfo])]
    param()
}

<#
.SYNOPSIS
Gets an object that represents the current host program.
#>
function Get-Host {
    [CmdletBinding()]
    param()
}

<#
.SYNOPSIS
Creates an XML-based representation of an object.
#>
function ConvertTo-Xml {
    [CmdletBinding()]
    [OutputType([xml])]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [psobject]$InputObject,
        [int]$Depth = 1,
        [switch]$NoTypeInformation,
        [ValidateSet('Stream', 'String', 'Document')]
        [string]$As = 'Document'
    )
}

<#
.SYNOPSIS
Converts the contents of a string or a file to a MarkdownInfo object (PowerShell 6.1+).
#>
function ConvertFrom-Markdown {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path,
        [string]$InputObject,
        [switch]$AsVT100EncodedString
    )
}

<#
.SYNOPSIS
Displays a file or other input as hexadecimal.
#>
function Format-Hex {
    [CmdletBinding()]
    [Alias('fhx')]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path,
        [Alias('PSPath', 'LP')]
        [string[]]$LiteralPath,
        [Parameter(ValueFromPipeline)]
        [object]$InputObject,
        [ValidateSet('Ascii', 'UTF32', 'UTF7', 'UTF8', 'BigEndianUnicode', 'Unicode')]
        [string]$Encoding,
        [long]$Count,
        [long]$Offset,
        [switch]$Raw
    )
}

<#
.SYNOPSIS
Sends output to an interactive table in a separate window.
#>
function Out-GridView {
    [CmdletBinding()]
    [Alias('ogv')]
    param(
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [string]$Title,
        [switch]$Wait,
        [ValidateSet('None', 'Single', 'Multiple')]
        [string]$OutputMode,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Enables the breakpoints in the current console.
#>
function Enable-PSBreakpoint {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('ebp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Breakpoint,
        [int[]]$Id,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Disables the breakpoints in the current console.
#>
function Disable-PSBreakpoint {
    [CmdletBinding(SupportsShouldProcess)]
    [Alias('dbp')]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipeline)]
        [object[]]$Breakpoint,
        [int[]]$Id,
        [switch]$PassThru
    )
}

<#
.SYNOPSIS
Configures and starts a trace of the specified expression or command.
#>
function Trace-Command {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string[]]$Name,
        [Parameter(Mandatory, Position = 1)]
        [scriptblock]$Expression,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject,
        [string]$FilePath,
        [switch]$PSHost,
        [switch]$Debugger
    )
}

<#
.SYNOPSIS
Uses a customized view to format the output.
#>
function Format-Custom {
    [CmdletBinding()]
    [Alias('fc')]
    param(
        [Parameter(Position = 0)]
        [object[]]$Property,
        [int]$Depth,
        [Parameter(ValueFromPipeline)]
        [psobject]$InputObject
    )
}
