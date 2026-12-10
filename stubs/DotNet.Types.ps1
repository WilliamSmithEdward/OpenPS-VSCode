# Bundled OpenPS stubs for common .NET types and PowerShell type accelerators

class string {
    static [string]$Empty
    [int]$Length
    [string] Substring([int]$startIndex) { return '' }
    [string] Substring([int]$startIndex, [int]$length) { return '' }
    [string] Trim() { return '' }
    [string] Trim([char[]]$trimChars) { return '' }
    [string] TrimStart() { return '' }
    [string] TrimEnd() { return '' }
    [string] ToLower() { return '' }
    [string] ToLowerInvariant() { return '' }
    [string] ToUpper() { return '' }
    [string] ToUpperInvariant() { return '' }
    [string] Replace([string]$oldValue, [string]$newValue) { return '' }
    [string] Replace([char]$oldChar, [char]$newChar) { return '' }
    [string[]] Split([string]$separator) { return @() }
    [string[]] Split([char[]]$separator) { return @() }
    [string[]] Split([string[]]$separator, [object]$options) { return @() }
    [string[]] Split([char]$separator, [int]$count) { return @() }
    [char[]] ToCharArray() { return @() }
    [bool] Contains([string]$value) { return $false }
    [bool] Contains([string]$value, [object]$comparisonType) { return $false }
    [bool] StartsWith([string]$value) { return $false }
    [bool] StartsWith([string]$value, [object]$comparisonType) { return $false }
    [bool] EndsWith([string]$value) { return $false }
    [bool] EndsWith([string]$value, [object]$comparisonType) { return $false }
    [bool] Equals([string]$value, [object]$comparisonType) { return $false }
    [int] IndexOf([string]$value) { return -1 }
    [int] IndexOf([string]$value, [int]$startIndex) { return -1 }
    [int] IndexOf([string]$value, [object]$comparisonType) { return -1 }
    [int] LastIndexOf([string]$value) { return -1 }
    [string] PadLeft([int]$totalWidth) { return '' }
    [string] PadLeft([int]$totalWidth, [char]$paddingChar) { return '' }
    [string] PadRight([int]$totalWidth) { return '' }
    [string] PadRight([int]$totalWidth, [char]$paddingChar) { return '' }
    [string] Insert([int]$startIndex, [string]$value) { return '' }
    [string] Remove([int]$startIndex) { return '' }
    [string] Remove([int]$startIndex, [int]$count) { return '' }
    static [bool] IsNullOrEmpty([string]$value) { return $true }
    static [bool] IsNullOrWhiteSpace([string]$value) { return $true }
    static [int] Compare([string]$strA, [string]$strB) { return 0 }
    static [string] Join([string]$separator, [object[]]$values) { return '' }
    static [string] Format([string]$format, [object[]]$args) { return '' }
}

class int {
    static [int]$MinValue
    static [int]$MaxValue
    static [int] Parse([string]$s) { return 0 }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
    [string] ToString() { return '' }
}

class long {
    static [long]$MinValue
    static [long]$MaxValue
    static [long] Parse([string]$s) { return 0 }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
}

class double {
    static [double]$NaN
    static [double]$PositiveInfinity
    static [double] Parse([string]$s) { return 0 }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
}

class decimal {
    static [decimal] Parse([string]$s) { return 0 }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
    static [decimal] Round([decimal]$d, [int]$decimals) { return 0 }
}

class bool {
    static [bool] Parse([string]$value) { return $false }
    static [bool] TryParse([string]$value, [ref]$result) { return $false }
    [int] CompareTo([bool]$value) { return 0 }
}

class datetime {
    [int]$Year
    [int]$Month
    [int]$Day
    [int]$Hour
    [int]$Minute
    [int]$Second
    [int]$Millisecond
    [datetime]$Date
    [timespan]$TimeOfDay
    [string]$DayOfWeek
    [int]$DayOfYear
    [long]$Ticks
    static [datetime]$Now
    static [datetime]$UtcNow
    static [datetime]$Today
    static [datetime]$MinValue
    static [datetime]$MaxValue
    datetime([int]$year, [int]$month, [int]$day) {}
    datetime([int]$year, [int]$month, [int]$day, [int]$hour, [int]$minute, [int]$second) {}
    [datetime] AddYears([int]$value) { return $this }
    [datetime] AddMonths([int]$months) { return $this }
    [datetime] AddDays([double]$value) { return $this }
    [datetime] AddHours([double]$value) { return $this }
    [datetime] AddMinutes([double]$value) { return $this }
    [datetime] AddSeconds([double]$value) { return $this }
    [datetime] AddMilliseconds([double]$value) { return $this }
    [datetime] Add([timespan]$value) { return $this }
    [timespan] Subtract([datetime]$value) { return [timespan]::Zero }
    [datetime] ToUniversalTime() { return $this }
    [datetime] ToLocalTime() { return $this }
    [string] ToString() { return '' }
    [string] ToString([string]$format) { return '' }
    static [datetime] Parse([string]$s) { return [datetime]::Now }
    static [datetime] ParseExact([string]$s, [string]$format, [object]$provider) { return [datetime]::Now }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
}

class timespan {
    [int]$Days
    [int]$Hours
    [int]$Minutes
    [int]$Seconds
    [int]$Milliseconds
    [long]$Ticks
    [double]$TotalDays
    [double]$TotalHours
    [double]$TotalMinutes
    [double]$TotalSeconds
    [double]$TotalMilliseconds
    static [timespan]$Zero
    timespan() {}
    timespan([int]$hours, [int]$minutes, [int]$seconds) {}
    timespan([int]$days, [int]$hours, [int]$minutes, [int]$seconds) {}
    static [timespan] FromDays([double]$value) { return [timespan]::new() }
    static [timespan] FromHours([double]$value) { return [timespan]::new() }
    static [timespan] FromMinutes([double]$value) { return [timespan]::new() }
    static [timespan] FromSeconds([double]$value) { return [timespan]::new() }
    static [timespan] FromMilliseconds([double]$value) { return [timespan]::new() }
    static [timespan] FromTicks([long]$value) { return [timespan]::new() }
    static [timespan] Parse([string]$s) { return [timespan]::Zero }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
    [string] ToString() { return '' }
}

class guid {
    static [guid]$Empty
    static [guid] NewGuid() { return [guid]::Empty }
    static [guid] Parse([string]$input) { return [guid]::Empty }
    static [bool] TryParse([string]$input, [ref]$result) { return $false }
    [string] ToString() { return '' }
    [string] ToString([string]$format) { return '' }
}

class uri {
    [string]$AbsoluteUri
    [string]$AbsolutePath
    [string]$Host
    [int]$Port
    [string]$Scheme
    [string]$Query
    [string]$Fragment
    uri([string]$uriString) {}
    uri([uri]$baseUri, [string]$relativeUri) {}
}

class regex {
    regex([string]$pattern) {}
    [bool] IsMatch([string]$input) { return $false }
    [match] Match([string]$input) { return [match]::new() }
    [match[]] Matches([string]$input) { return @() }
    [string] Replace([string]$input, [string]$replacement) { return '' }
    [string[]] Split([string]$input) { return @() }
    static [bool] IsMatch([string]$input, [string]$pattern) { return $false }
    static [match] Match([string]$input, [string]$pattern) { return [match]::new() }
    static [match[]] Matches([string]$input, [string]$pattern) { return @() }
    static [string] Replace([string]$input, [string]$pattern, [string]$replacement) { return '' }
    static [string[]] Split([string]$input, [string]$pattern) { return @() }
    static [string] Escape([string]$str) { return '' }
}

class hashtable {
    [int]$Count
    [object[]]$Keys
    [object[]]$Values
    [bool] Contains([object]$key) { return $false }
    [bool] ContainsKey([object]$key) { return $false }
    [bool] ContainsValue([object]$value) { return $false }
    [void] Add([object]$key, [object]$value) {}
    [void] Remove([object]$key) {}
    [void] Clear() {}
    [hashtable] Clone() { return @{} }
    [object] GetEnumerator() { return $null }
}

class ordered : hashtable {
    [void] Insert([int]$index, [object]$key, [object]$value) {}
    [void] RemoveAt([int]$index) {}
}

class array {
    [int]$Length
    [int]$Count
    [int]$Rank
    [int] IndexOf([object]$value) { return -1 }
    [void] Clear() {}
    static [void] Sort([array]$array) {}
    static [void] Reverse([array]$array) {}
    static [int] IndexOf([array]$array, [object]$value) { return -1 }
    static [int] LastIndexOf([array]$array, [object]$value) { return -1 }
    static [void] Copy([array]$sourceArray, [array]$destinationArray, [int]$length) {}
    static [void] Resize([ref]$array, [int]$newSize) {}
    static [object[]] Empty() { return @() }
}

class pscredential {
    [string]$UserName
    [securestring]$Password
    pscredential([string]$userName, [securestring]$password) {}
    [object] GetNetworkCredential() { return $null }
}

class securestring {
    [int]$Length
    [void] Clear() {}
    [void] MakeReadOnly() {}
    [bool] IsReadOnly() { return $false }
}

class scriptblock {
    [object] Invoke() { return $null }
    [object] Invoke([object[]]$args) { return $null }
    [object] InvokeReturnAsIs([object[]]$args) { return $null }
    [scriptblock] GetNewClosure() { return $this }
    static [scriptblock] Create([string]$script) { return {} }
}

class version {
    [int]$Major
    [int]$Minor
    [int]$Build
    [int]$Revision
    version([string]$version) {}
    version([int]$major, [int]$minor) {}
    version([int]$major, [int]$minor, [int]$build) {}
    static [version] Parse([string]$input) { return [version]::new() }
    static [bool] TryParse([string]$input, [ref]$result) { return $false }
}

class math {
    static [double]$PI
    static [double]$E
    static [double] Abs([double]$value) { return 0 }
    static [double] Ceiling([double]$a) { return 0 }
    static [double] Floor([double]$d) { return 0 }
    static [double] Round([double]$value, [int]$digits) { return 0 }
    static [double] Max([double]$val1, [double]$val2) { return 0 }
    static [double] Min([double]$val1, [double]$val2) { return 0 }
    static [double] Pow([double]$x, [double]$y) { return 0 }
    static [double] Sqrt([double]$d) { return 0 }
}

class environment {
    static [string]$MachineName
    static [string]$UserName
    static [string]$UserDomainName
    static [string]$CurrentDirectory
    static [string]$NewLine
    static [int]$ProcessorCount
    static [int]$ProcessId
    static [bool]$Is64BitOperatingSystem
    static [string] GetEnvironmentVariable([string]$variable) { return '' }
    static [void] SetEnvironmentVariable([string]$variable, [string]$value) {}
    static [string] ExpandEnvironmentVariables([string]$name) { return '' }
    static [void] Exit([int]$exitCode) {}
}

class path {
    static [char]$DirectorySeparatorChar
    static [char]$PathSeparator
    static [string] Combine([string]$path1, [string]$path2) { return '' }
    static [string] Combine([string]$path1, [string]$path2, [string]$path3) { return '' }
    static [string] Combine([string[]]$paths) { return '' }
    static [string] Join([string]$path1, [string]$path2) { return '' }
    static [string] GetRelativePath([string]$relativeTo, [string]$path) { return '' }
    static [string] GetFileName([string]$path) { return '' }
    static [string] GetFileNameWithoutExtension([string]$path) { return '' }
    static [string] GetExtension([string]$path) { return '' }
    static [bool] HasExtension([string]$path) { return $false }
    static [bool] IsPathRooted([string]$path) { return $false }
    static [string] GetPathRoot([string]$path) { return '' }
    static [string] GetDirectoryName([string]$path) { return '' }
    static [string] GetFullPath([string]$path) { return '' }
    static [string] GetTempPath() { return '' }
    static [string] GetTempFileName() { return '' }
    static [string] GetRandomFileName() { return '' }
    static [string] ChangeExtension([string]$path, [string]$extension) { return '' }
}

class file {
    static [bool] Exists([string]$path) { return $false }
    static [string] ReadAllText([string]$path) { return '' }
    static [string] ReadAllText([string]$path, [encoding]$encoding) { return '' }
    static [string[]] ReadAllLines([string]$path) { return @() }
    static [string[]] ReadLines([string]$path) { return @() }
    static [byte[]] ReadAllBytes([string]$path) { return @() }
    static [void] WriteAllText([string]$path, [string]$contents) {}
    static [void] WriteAllText([string]$path, [string]$contents, [encoding]$encoding) {}
    static [void] WriteAllLines([string]$path, [string[]]$contents) {}
    static [void] WriteAllBytes([string]$path, [byte[]]$bytes) {}
    static [void] AppendAllText([string]$path, [string]$contents) {}
    static [void] AppendAllLines([string]$path, [string[]]$contents) {}
    static [void] Delete([string]$path) {}
    static [void] Copy([string]$sourceFileName, [string]$destFileName) {}
    static [void] Copy([string]$sourceFileName, [string]$destFileName, [bool]$overwrite) {}
    static [void] Move([string]$sourceFileName, [string]$destFileName) {}
    static [void] Move([string]$sourceFileName, [string]$destFileName, [bool]$overwrite) {}
    static [object] OpenRead([string]$path) { return $null }
    static [object] OpenWrite([string]$path) { return $null }
    static [object] Create([string]$path) { return $null }
}

class directory {
    static [bool] Exists([string]$path) { return $false }
    static [string[]] GetFiles([string]$path) { return @() }
    static [string[]] GetFiles([string]$path, [string]$searchPattern) { return @() }
    static [string[]] GetDirectories([string]$path) { return @() }
    static [string[]] GetDirectories([string]$path, [string]$searchPattern) { return @() }
    static [string[]] EnumerateFiles([string]$path) { return @() }
    static [string[]] EnumerateFiles([string]$path, [string]$searchPattern) { return @() }
    static [string[]] EnumerateDirectories([string]$path) { return @() }
    static [directoryinfo] CreateDirectory([string]$path) { return [directoryinfo]::new() }
    static [void] Delete([string]$path) {}
    static [void] Delete([string]$path, [bool]$recursive) {}
}

class fileinfo {
    [string]$Name
    [string]$FullName
    [string]$BaseName
    [string]$Extension
    [string]$DirectoryName
    [directoryinfo]$Directory
    [long]$Length
    [bool]$Exists
    [bool]$IsReadOnly
    [datetime]$CreationTime
    [datetime]$LastWriteTime
    [datetime]$LastAccessTime
    fileinfo([string]$fileName) {}
    [void] Delete() {}
    [fileinfo] CopyTo([string]$destFileName) { return $this }
    [fileinfo] CopyTo([string]$destFileName, [bool]$overwrite) { return $this }
    [void] MoveTo([string]$destFileName) {}
}

class directoryinfo {
    [string]$Name
    [string]$FullName
    [bool]$Exists
    [directoryinfo]$Parent
    [datetime]$CreationTime
    [datetime]$LastWriteTime
    directoryinfo([string]$path) {}
    [fileinfo[]] GetFiles() { return @() }
    [fileinfo[]] GetFiles([string]$searchPattern) { return @() }
    [directoryinfo[]] GetDirectories() { return @() }
    [directoryinfo[]] GetDirectories([string]$searchPattern) { return @() }
    [fileinfo[]] EnumerateFiles([string]$searchPattern) { return @() }
    [directoryinfo[]] EnumerateDirectories([string]$searchPattern) { return @() }
    [void] Create() {}
    [void] Delete() {}
    [void] Delete([bool]$recursive) {}
}

class process {
    [int]$Id
    [string]$ProcessName
    [string]$Name
    [string]$Path
    [string]$MainWindowTitle
    [double]$CPU
    [long]$WorkingSet64
    [long]$PrivateMemorySize64
    [int]$HandleCount
    [bool]$HasExited
    [int]$ExitCode
    [datetime]$StartTime
    [void] Kill() {}
    [bool] WaitForExit([int]$milliseconds) { return $true }
    static [process[]] GetProcesses() { return @() }
    static [process] GetCurrentProcess() { return [process]::new() }
}

class servicecontroller {
    [string]$Name
    [string]$ServiceName
    [string]$DisplayName
    [string]$Status
    [string]$StartType
    [bool]$CanStop
    [bool]$CanPauseAndContinue
    [void] Start() {}
    [void] Stop() {}
    [void] Refresh() {}
}

class exception {
    [string]$Message
    [string]$StackTrace
    [string]$Source
    [exception]$InnerException
    [string] ToString() { return '' }
}

class console {
    static [void] WriteLine([string]$value) {}
    static [void] Write([string]$value) {}
    static [string] ReadLine() { return '' }
    static [void] Clear() {}
}

class object {
    [string] ToString() { return '' }
    [object] GetType() { return $null }
    [int] GetHashCode() { return 0 }
    [bool] Equals([object]$obj) { return $false }
}

class char {
    static [bool] IsDigit([char]$c) { return $false }
    static [bool] IsLetter([char]$c) { return $false }
    static [bool] IsLetterOrDigit([char]$c) { return $false }
    static [bool] IsWhiteSpace([char]$c) { return $false }
    static [bool] IsUpper([char]$c) { return $false }
    static [bool] IsLower([char]$c) { return $false }
    static [char] ToLower([char]$c) { return $c }
    static [char] ToUpper([char]$c) { return $c }
}

class byte {
    static [byte]$MinValue
    static [byte]$MaxValue
    static [byte] Parse([string]$s) { return 0 }
    static [bool] TryParse([string]$s, [ref]$result) { return $false }
}

class errorrecord {
    [exception]$Exception
    [string]$FullyQualifiedErrorId
    [object]$TargetObject
    [object]$CategoryInfo
    [invocationinfo]$InvocationInfo
    [string]$ScriptStackTrace
    [object]$ErrorDetails
    [string] ToString() { return '' }
}

class psobject {
    [object]$BaseObject
    [object]$Properties
    [object]$Methods
    [object]$Members
    [string[]]$TypeNames
    [psobject] Copy() { return $this }
    [string] ToString() { return '' }
}

class pscustomobject : psobject {
}

class xml {
    [object]$DocumentElement
    [string]$InnerXml
    [string]$OuterXml
    [string]$InnerText
    [void] Load([string]$filename) {}
    [void] LoadXml([string]$xml) {}
    [void] Save([string]$filename) {}
    [object] SelectSingleNode([string]$xpath) { return $null }
    [object[]] SelectNodes([string]$xpath) { return @() }
}

class psmoduleinfo {
    [string]$Name
    [string]$Path
    [string]$ModuleBase
    [version]$Version
    [guid]$Guid
    [string]$Description
    [string]$Author
    [string]$ModuleType
    [hashtable]$ExportedFunctions
    [hashtable]$ExportedCmdlets
    [hashtable]$ExportedAliases
    [hashtable]$ExportedCommands
    [hashtable]$ExportedVariables
}

class commandinfo {
    [string]$Name
    [string]$CommandType
    [string]$Source
    [string]$ModuleName
    [psmoduleinfo]$Module
    [version]$Version
    [hashtable]$Parameters
    [object[]]$ParameterSets
    [string]$Definition
}

class stringbuilder {
    [int]$Length
    [int]$Capacity
    stringbuilder() {}
    stringbuilder([string]$value) {}
    [stringbuilder] Append([string]$value) { return $this }
    [stringbuilder] AppendLine() { return $this }
    [stringbuilder] AppendLine([string]$value) { return $this }
    [stringbuilder] AppendFormat([string]$format, [object[]]$args) { return $this }
    [stringbuilder] Insert([int]$index, [string]$value) { return $this }
    [stringbuilder] Remove([int]$startIndex, [int]$length) { return $this }
    [stringbuilder] Replace([string]$oldValue, [string]$newValue) { return $this }
    [stringbuilder] Clear() { return $this }
    [string] ToString() { return '' }
}

class stopwatch {
    [bool]$IsRunning
    [timespan]$Elapsed
    [long]$ElapsedMilliseconds
    [long]$ElapsedTicks
    stopwatch() {}
    [void] Start() {}
    [void] Stop() {}
    [void] Reset() {}
    [void] Restart() {}
    static [stopwatch] StartNew() { return [stopwatch]::new() }
    static [long] GetTimestamp() { return 0 }
}

class list {
    [int]$Count
    [int]$Capacity
    list() {}
    list([int]$capacity) {}
    [void] Add([object]$item) {}
    [void] AddRange([object[]]$collection) {}
    [bool] Remove([object]$item) { return $false }
    [void] RemoveAt([int]$index) {}
    [int] RemoveAll([object]$match) { return 0 }
    [void] RemoveRange([int]$index, [int]$count) {}
    [void] Insert([int]$index, [object]$item) {}
    [bool] Contains([object]$item) { return $false }
    [bool] Exists([object]$match) { return $false }
    [object] Find([object]$match) { return $null }
    [list] FindAll([object]$match) { return [list]::new() }
    [list] GetRange([int]$index, [int]$count) { return [list]::new() }
    [int] IndexOf([object]$item) { return -1 }
    [void] Clear() {}
    [void] Sort() {}
    [void] Reverse() {}
    [object[]] ToArray() { return @() }
}

class dictionary {
    [int]$Count
    [object[]]$Keys
    [object[]]$Values
    dictionary() {}
    dictionary([stringcomparer]$comparer) {}
    [void] Add([object]$key, [object]$value) {}
    [bool] TryAdd([object]$key, [object]$value) { return $false }
    [bool] Remove([object]$key) { return $false }
    [bool] ContainsKey([object]$key) { return $false }
    [bool] ContainsValue([object]$value) { return $false }
    [bool] TryGetValue([object]$key, [ref]$value) { return $false }
    [void] Clear() {}
}

class hashset {
    [int]$Count
    hashset() {}
    [bool] Add([object]$item) { return $false }
    [bool] Remove([object]$item) { return $false }
    [bool] Contains([object]$item) { return $false }
    [void] UnionWith([object[]]$other) {}
    [void] IntersectWith([object[]]$other) {}
    [void] ExceptWith([object[]]$other) {}
    [void] Clear() {}
}

class arraylist {
    [int]$Count
    arraylist() {}
    [int] Add([object]$value) { return 0 }
    [void] AddRange([object[]]$c) {}
    [void] Remove([object]$obj) {}
    [void] RemoveAt([int]$index) {}
    [bool] Contains([object]$item) { return $false }
    [int] IndexOf([object]$value) { return -1 }
    [void] Clear() {}
    [void] Sort() {}
    [object[]] ToArray() { return @() }
}

class httpclient {
    [uri]$BaseAddress
    [timespan]$Timeout
    [object]$DefaultRequestHeaders
    httpclient() {}
    [object] GetAsync([string]$requestUri) { return $null }
    [object] GetStringAsync([string]$requestUri) { return $null }
    [object] PostAsync([string]$requestUri, [object]$content) { return $null }
    [object] SendAsync([object]$request) { return $null }
    [void] Dispose() {}
}

class convert {
    static [string] ToBase64String([byte[]]$inArray) { return '' }
    static [byte[]] FromBase64String([string]$s) { return @() }
    static [int] ToInt32([object]$value) { return 0 }
    static [long] ToInt64([object]$value) { return 0 }
    static [double] ToDouble([object]$value) { return 0 }
    static [bool] ToBoolean([object]$value) { return $false }
    static [string] ToString([object]$value) { return '' }
}

class encoding {
    static [encoding]$UTF8
    static [encoding]$ASCII
    static [encoding]$Unicode
    static [encoding]$UTF32
    static [encoding]$Default
    static [encoding] GetEncoding([string]$name) { return [encoding]::UTF8 }
    static [encoding] GetEncoding([int]$codepage) { return [encoding]::UTF8 }
    [byte[]] GetBytes([string]$s) { return @() }
    [string] GetString([byte[]]$bytes) { return '' }
}

class match {
    [bool]$Success
    [string]$Value
    [int]$Index
    [int]$Length
    [object[]]$Groups
    [match] NextMatch() { return $this }
}

class pathinfo {
    [string]$Path
    [string]$ProviderPath
    [object]$Provider
    [object]$Drive
    [string] ToString() { return '' }
}

class matchinfo {
    [string]$Path
    [string]$Filename
    [int]$LineNumber
    [string]$Line
    [string]$Pattern
    [match[]]$Matches
    [object]$Context
    [bool]$IgnoreCase
}

class webresponseobject {
    [int]$StatusCode
    [string]$StatusDescription
    [string]$Content
    [string]$RawContent
    [long]$RawContentLength
    [memorystream]$RawContentStream
    [hashtable]$Headers
    [object]$BaseResponse
    [object[]]$Links
    [object[]]$Images
    [object]$InputFields
}

class groupinfo {
    [int]$Count
    [string]$Name
    [object[]]$Group
    [object[]]$Values
}

class genericmeasureinfo {
    [int]$Count
    [double]$Sum
    [double]$Average
    [double]$Maximum
    [double]$Minimum
    [double]$StandardDeviation
    [string]$Property
}

class job {
    [int]$Id
    [string]$Name
    [string]$State
    [bool]$HasMoreData
    [string]$Location
    [string]$Command
    [job[]]$ChildJobs
    [datetime]$PSBeginTime
    [datetime]$PSEndTime
}

class jsonserializer {
    static [string] Serialize([object]$value) { return '' }
    static [object] Deserialize([string]$json, [object]$returnType) { return $null }
}

class datetimeoffset {
    [datetime]$DateTime
    [datetime]$UtcDateTime
    [datetime]$LocalDateTime
    [timespan]$Offset
    [int]$Year
    [int]$Month
    [int]$Day
    [int]$Hour
    [int]$Minute
    [int]$Second
    [long]$Ticks
    static [datetimeoffset]$Now
    static [datetimeoffset]$UtcNow
    static [datetimeoffset] FromUnixTimeSeconds([long]$seconds) { return [datetimeoffset]::UtcNow }
    static [datetimeoffset] FromUnixTimeMilliseconds([long]$milliseconds) { return [datetimeoffset]::UtcNow }
    [long] ToUnixTimeSeconds() { return 0 }
    [long] ToUnixTimeMilliseconds() { return 0 }
    [datetimeoffset] ToUniversalTime() { return $this }
    [datetimeoffset] ToLocalTime() { return $this }
    [string] ToString() { return '' }
    [string] ToString([string]$format) { return '' }
    static [datetimeoffset] Parse([string]$input) { return [datetimeoffset]::UtcNow }
    static [bool] TryParse([string]$input, [ref]$result) { return $false }
}

class stringcomparer {
    static [stringcomparer]$OrdinalIgnoreCase
    static [stringcomparer]$Ordinal
    static [stringcomparer]$InvariantCultureIgnoreCase
    static [stringcomparer]$InvariantCulture
    static [stringcomparer]$CurrentCultureIgnoreCase
    static [stringcomparer]$CurrentCulture
    [int] Compare([string]$x, [string]$y) { return 0 }
    [bool] Equals([string]$x, [string]$y) { return $false }
}

class utf8encoding : encoding {
    utf8encoding() {}
    utf8encoding([bool]$encoderShouldEmitUTF8Identifier) {}
}

class streamreader {
    [bool]$EndOfStream
    [encoding]$CurrentEncoding
    streamreader([string]$path) {}
    streamreader([object]$stream, [encoding]$encoding) {}
    [string] ReadLine() { return '' }
    [string] ReadToEnd() { return '' }
    [void] Close() {}
    [void] Dispose() {}
}

class streamwriter {
    [bool]$AutoFlush
    [encoding]$Encoding
    streamwriter([string]$path) {}
    streamwriter([string]$path, [bool]$append, [encoding]$encoding) {}
    streamwriter([object]$stream, [encoding]$encoding) {}
    [void] Write([string]$value) {}
    [void] WriteLine([string]$value) {}
    [void] Flush() {}
    [void] Close() {}
    [void] Dispose() {}
}

class memorystream {
    [long]$Length
    [long]$Position
    [int]$Capacity
    memorystream() {}
    memorystream([byte[]]$buffer) {}
    [byte[]] ToArray() { return @() }
    [int] Read([byte[]]$buffer, [int]$offset, [int]$count) { return 0 }
    [void] Write([byte[]]$buffer, [int]$offset, [int]$count) {}
    [void] CopyTo([object]$destination) {}
    [void] Flush() {}
    [void] Dispose() {}
}

class filestream {
    [string]$Name
    [long]$Length
    [long]$Position
    [bool]$CanRead
    [bool]$CanWrite
    [int] Read([byte[]]$buffer, [int]$offset, [int]$count) { return 0 }
    [void] Write([byte[]]$buffer, [int]$offset, [int]$count) {}
    [void] Flush() {}
    [void] Close() {}
    [void] Dispose() {}
}

class wildcardpattern {
    wildcardpattern([string]$pattern) {}
    wildcardpattern([string]$pattern, [object]$options) {}
    [bool] IsMatch([string]$input) { return $false }
    static [string] Escape([string]$pattern) { return '' }
    static [string] Unescape([string]$pattern) { return '' }
    static [bool] ContainsWildcardCharacters([string]$pattern) { return $false }
}

class processstartinfo {
    [string]$FileName
    [string]$Arguments
    [string]$WorkingDirectory
    [bool]$UseShellExecute
    [bool]$RedirectStandardOutput
    [bool]$RedirectStandardError
    [bool]$RedirectStandardInput
    [bool]$CreateNoWindow
    [hashtable]$Environment
    processstartinfo() {}
    processstartinfo([string]$fileName) {}
    processstartinfo([string]$fileName, [string]$arguments) {}
}

class task {
    [bool]$IsCompleted
    [bool]$IsFaulted
    [bool]$IsCanceled
    [object]$Result
    [exception]$Exception
    [string]$Status
    [void] Wait() {}
    [bool] Wait([int]$millisecondsTimeout) { return $true }
    [object] GetAwaiter() { return $null }
    static [task] Delay([int]$millisecondsDelay) { return [task]::new() }
    static [task] WhenAll([task[]]$tasks) { return [task]::new() }
    static [task] WhenAny([task[]]$tasks) { return [task]::new() }
}

class cultureinfo {
    [string]$Name
    [string]$DisplayName
    [string]$EnglishName
    [string]$TwoLetterISOLanguageName
    static [cultureinfo]$CurrentCulture
    static [cultureinfo]$CurrentUICulture
    static [cultureinfo]$InvariantCulture
    cultureinfo([string]$name) {}
    static [cultureinfo] GetCultureInfo([string]$name) { return [cultureinfo]::InvariantCulture }
}

class invocationinfo {
    [string]$ScriptName
    [int]$ScriptLineNumber
    [int]$OffsetInLine
    [string]$Line
    [string]$PositionMessage
    [string]$InvocationName
    [string]$PSScriptRoot
    [string]$PSCommandPath
    [hashtable]$BoundParameters
    [object[]]$UnboundArguments
    [commandinfo]$MyCommand
}

class concurrentdictionary {
    [int]$Count
    [bool]$IsEmpty
    [object[]]$Keys
    [object[]]$Values
    concurrentdictionary() {}
    [bool] TryAdd([object]$key, [object]$value) { return $false }
    [bool] TryGetValue([object]$key, [ref]$value) { return $false }
    [bool] TryRemove([object]$key, [ref]$value) { return $false }
    [bool] TryUpdate([object]$key, [object]$newValue, [object]$comparisonValue) { return $false }
    [object] GetOrAdd([object]$key, [object]$value) { return $null }
    [object] AddOrUpdate([object]$key, [object]$addValue, [object]$updateValueFactory) { return $null }
    [bool] ContainsKey([object]$key) { return $false }
    [void] Clear() {}
}
