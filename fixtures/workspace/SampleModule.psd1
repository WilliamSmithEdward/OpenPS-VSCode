@{
    RootModule           = 'SampleModule.psm1'
    ModuleVersion        = '1.2.0'
    GUID                 = '7a4c9f12-2d41-4e6b-9c31-98a2f4d01e55'
    Author               = 'OpenPS Fixtures'
    CompanyName          = 'OpenPS'
    Description          = 'Sample PowerShell module used by OpenPS integration tests.'
    PowerShellVersion    = '7.0'
    CompatiblePSEditions = @('Core', 'Desktop')
    FunctionsToExport    = @('Get-UserGreeting', 'Get-ActiveUsers')
    CmdletsToExport      = @()
    VariablesToExport    = @()
    AliasesToExport      = @('gug')
    RequiredModules      = @(
        @{ ModuleName = 'Pester'; ModuleVersion = '5.5.0' }
    )
    PrivateData          = @{
        PSData = @{
            Tags       = @('Sample', 'PowerShell')
            ProjectUri = 'https://github.com/WilliamSmithEdward/OpenPS-VSCode'
        }
    }
}
