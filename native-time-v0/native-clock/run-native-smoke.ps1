param(
    [string]$Executable = (Join-Path $PSScriptRoot 'logical_clock_smoke.exe')
)

$ErrorActionPreference = 'Stop'
$testPath = (Resolve-Path -LiteralPath $Executable).Path
$workers = @()
try {
    foreach ($role in 'browser-queue-model', 'renderer-queue-model') {
        $startInfo = [Diagnostics.ProcessStartInfo]::new($testPath)
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $process = [Diagnostics.Process]::Start($startInfo)
        $workers += [PSCustomObject]@{
            Role = $role
            Process = $process
            Output = $process.StandardOutput.ReadToEndAsync()
            ErrorOutput = $process.StandardError.ReadToEndAsync()
        }
    }

    $results = foreach ($worker in $workers) {
        if (-not $worker.Process.WaitForExit(8000)) {
            throw "Timed out waiting for $($worker.Role)"
        }
        $measurement = $worker.Output.GetAwaiter().GetResult()
        $errors = $worker.ErrorOutput.GetAwaiter().GetResult()
        if ($worker.Process.ExitCode -ne 0) {
            throw "Native smoke failed in $($worker.Role): $measurement $errors"
        }
        [ordered]@{
            role = $worker.Role
            processId = $worker.Process.Id
            measurements = (ConvertFrom-Json -InputObject $measurement)
        }
    }
    [ordered]@{
        test = 'portable-native-real-wait'
        chromiumBuilt = $false
        processes = @($results)
    } | ConvertTo-Json -Depth 8
}
finally {
    foreach ($worker in $workers) {
        if (-not $worker.Process.HasExited) {
            $worker.Process.Kill()
        }
        $worker.Process.Dispose()
    }
}
