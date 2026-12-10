#Requires -Version 7.0
. "$PSScriptRoot/../SampleModule.psm1"

# TODO: Add logging telemetry for greeting pipeline
$profile = [UserProfile]::new('u-42', 'Ada')
$message = Get-UserGreeting -Name $profile.DisplayName -Tone 'Formal'
$greeting = $profile.Greet('Welcome')

$config = [PSCustomObject]@{
    Environment = 'Production'
    RetryCount  = 3
    Enabled     = $true
}
$envName = $config.Environment

$topProcesses = Get-Process | Where-Object { $_.CPU -gt 1 } | ForEach-Object { $_.Name }
$maxVal = [Math]::Max(10, 20)
Write-Output "$message $greeting ($envName) $maxVal"
