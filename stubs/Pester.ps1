# Bundled OpenPS stubs for Pester v5 testing framework

<#
.SYNOPSIS
Creates a logical group of Pester tests.
.PARAMETER Name
The name of the test group.
.PARAMETER Fixture
The script block containing Context and It blocks.
#>
function Describe {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Position = 1)]
        [scriptblock]$Fixture,
        [string[]]$Tag,
        [object[]]$ForEach,
        [switch]$Skip
    )
}

<#
.SYNOPSIS
Provides logical grouping of It blocks within a single Describe block.
#>
function Context {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Position = 1)]
        [scriptblock]$Fixture,
        [string[]]$Tag,
        [object[]]$ForEach,
        [switch]$Skip
    )
}

<#
.SYNOPSIS
Validates the results of a test inside of a Describe or Context block.
#>
function It {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Position = 1)]
        [scriptblock]$Test,
        [object[]]$TestCases,
        [object[]]$ForEach,
        [string[]]$Tag,
        [switch]$Skip,
        [switch]$Pending
    )
}

<#
.SYNOPSIS
Defines a setup script block that runs once before all tests in the enclosing Describe or Context block.
#>
function BeforeAll {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Scriptblock
    )
}

<#
.SYNOPSIS
Defines a teardown script block that runs once after all tests in the enclosing Describe or Context block.
#>
function AfterAll {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Scriptblock
    )
}

<#
.SYNOPSIS
Defines a setup script block that runs before every It block in the current Describe or Context block.
#>
function BeforeEach {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Scriptblock
    )
}

<#
.SYNOPSIS
Defines a teardown script block that runs after every It block in the current Describe or Context block.
#>
function AfterEach {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Scriptblock
    )
}

<#
.SYNOPSIS
Runs setup code during the Pester v5 Discovery phase.
#>
function BeforeDiscovery {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [scriptblock]$Scriptblock
    )
}

<#
.SYNOPSIS
Provides assertion convenience methods for comparing objects and throwing test failures when test expectations fail.
#>
function Should {
    [CmdletBinding()]
    param(
        [Parameter(ValueFromPipeline)]
        [object]$ActualValue,
        [switch]$Not,
        [object]$Be,
        [object]$BeExactly,
        [object]$BeGreaterThan,
        [object]$BeGreaterOrEqual,
        [object]$BeLessThan,
        [object]$BeLessOrEqual,
        [string]$BeLike,
        [string]$BeLikeExactly,
        [string]$Match,
        [string]$MatchExactly,
        [object]$BeOfType,
        [object[]]$BeIn,
        [object]$Contain,
        [int]$HaveCount,
        [switch]$BeTrue,
        [switch]$BeFalse,
        [switch]$BeNullOrEmpty,
        [switch]$Exist,
        [switch]$Throw,
        [string]$ErrorId,
        [object]$ExceptionType,
        [switch]$PassThru,
        [double]$BeApproximately,
        [double]$Delta,
        [string]$FileContentMatch,
        [string]$FileContentMatchExactly,
        [string]$FileContentMatchMultiline,
        [string]$HaveParameter,
        [object]$Type,
        [object]$DefaultValue,
        [switch]$Mandatory,
        [switch]$Invoke,
        [switch]$InvokeVerifiable,
        [string]$CommandName,
        [string]$Scope,
        [string]$Because,
        [string]$ModuleName,
        [int]$Times,
        [switch]$Exactly,
        [scriptblock]$ParameterFilter,
        [switch]$ExclusiveFilter
    )
}

<#
.SYNOPSIS
Mocks the behavior of an existing command with an alternate implementation.
#>
function Mock {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$CommandName,
        [Parameter(Position = 1)]
        [scriptblock]$MockWith,
        [switch]$Verifiable,
        [scriptblock]$ParameterFilter,
        [string]$ModuleName
    )
}

<#
.SYNOPSIS
Evaluates a script block within the scope of a loaded module.
#>
function InModuleScope {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$ModuleName,
        [Parameter(Mandatory, Position = 1)]
        [scriptblock]$ScriptBlock
    )
}

<#
.SYNOPSIS
Creates a new Pester configuration object.
#>
function New-PesterConfiguration {
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [hashtable]$Hashtable
    )
}

<#
.SYNOPSIS
Creates a parameterized Pester v5 test container for Invoke-Pester.
#>
function New-PesterContainer {
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path,
        [scriptblock[]]$ScriptBlock,
        [hashtable]$Data
    )
}

<#
.SYNOPSIS
Runs Pester tests.
#>
function Invoke-Pester {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)]
        [string[]]$Path = '.',
        [object]$Configuration,
        [ValidateSet('None', 'Normal', 'Detailed', 'Diagnostic')]
        [string]$Output = 'Normal',
        [switch]$PassThru,
        [switch]$CI
    )
}

<#
.SYNOPSIS
Explicitly sets a Pester v5 test result to Skipped or Inconclusive at runtime.
#>
function Set-ItResult {
    [CmdletBinding()]
    param(
        [switch]$Skipped,
        [switch]$Inconclusive,
        [string]$Because
    )
}

<#
.SYNOPSIS
Creates an uninitialized instance of any .NET type for mocking in Pester v5 tests.
#>
function New-MockObject {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Type,
        [hashtable]$Properties,
        [hashtable]$Methods
    )
}

<#
.SYNOPSIS
Registers a custom assertion operator for use with Should.
#>
function Add-ShouldOperator {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [scriptblock]$Test,
        [string]$InternalName,
        [string[]]$Alias,
        [switch]$SupportsArrayInput
    )
}

<#
.SYNOPSIS
Checks whether a mocked command was called a specified number of times (Pester v4/v5 compatibility).
#>
function Assert-MockCalled {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)]
        [string]$CommandName,
        [int]$Times = 1,
        [switch]$Exactly,
        [scriptblock]$ParameterFilter,
        [string]$ModuleName,
        [string]$Scope
    )
}

<#
.SYNOPSIS
Checks whether all verifiable mocks were called (Pester v4/v5 compatibility).
#>
function Assert-VerifiableMock {
    [CmdletBinding()]
    param()
}
