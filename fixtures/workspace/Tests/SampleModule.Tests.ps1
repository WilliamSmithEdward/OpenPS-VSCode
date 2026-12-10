BeforeAll {
    . "$PSScriptRoot/../SampleModule.psm1"
}

Describe 'SampleModule' {
    Context 'Get-UserGreeting' {
        It 'formats a casual greeting by default' {
            Get-UserGreeting -Name 'Ada' | Should -Be 'Hello, Ada!'
        }

        It 'formats a formal greeting' {
            Get-UserGreeting -Name 'Grace' -Tone 'Formal' | Should -Be 'Good day, Grace.'
        }
    }

    Context 'UserProfile' {
        It 'describes the user profile' {
            $u = [UserProfile]::new('u-1', 'Ada')
            $u.Describe() | Should -Be 'Ada (u-1)'
        }
    }
}
