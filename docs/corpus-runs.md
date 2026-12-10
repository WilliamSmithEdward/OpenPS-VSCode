# OpenPS Corpus Benchmark Runs

`src/core/corpus.test.ts` benchmarks the pure OpenPS core engine (lexing,
parsing, symbol extraction, indexing, compile rules, semantic checks,
formatting, hover, and completion) over real open-source PowerShell
repositories without executing any PowerShell code.

## Reproducing

```bash
CORPUS=/path/to/powershell/repo CORPUS_REPORT=/path/to/report.json npx vitest run src/core/corpus.test.ts
```

## Budgets

- Interactive (hover / completion): `<16 ms` p99 (`<100 ms` max)
- File-wide (parse / check / format): `<50 ms` p99 (`<1 s` max)
- Cold indexing throughput: `>20 MB/s` on large repositories
- Crashes and depth overflows: `0`

## 50-Repository Baseline (v1.0.0)

- **Repositories:** 50 major open-source PowerShell projects
- **Total files:** 11,391 (76.60 MB, 78,991 indexed symbols)
- **Clean parse on valid PowerShell files:** 11,369 / 11,369 (100.0%)
- **Crashes / `tooDeep`:** 0 / 0
- **Worst-case p99 across all 50 repositories:** parse `7.262 ms`, check `5.432 ms`, format `4.580 ms`, hover `1.234 ms`, completion `1.498 ms`
- **Peak cold indexing CPU throughput:** `29.0 MB/s` (`dbatools`, 16.95 MB / 1,792 files)

| Repository | Files | Clean Parse | Size | CPU Throughput | Hover p99 | Completion p99 | Parse p99 | Check p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ActiveDirectoryDsc | 198 | 100.0% | 3.45 MB | 21.1 MB/s | 0.332 ms | 0.106 ms | 4.544 ms | 4.413 ms |
| BuildHelpers | 48 | 100.0% | 0.23 MB | 6.5 MB/s | 0.559 ms | 0.479 ms | 4.640 ms | 3.017 ms |
| BurntToast | 54 | 100.0% | 0.16 MB | 7.2 MB/s | 0.188 ms | 0.986 ms | 2.118 ms | 1.487 ms |
| CertificateDsc | 53 | 100.0% | 0.58 MB | 8.8 MB/s | 1.148 ms | 0.437 ms | 6.537 ms | 4.307 ms |
| choco | 356 | 100.0%* | 1.52 MB | 11.1 MB/s | 0.306 ms | 0.186 ms | 3.753 ms | 2.746 ms |
| ComputerManagementDsc | 173 | 100.0% | 1.36 MB | 16.6 MB/s | 0.631 ms | 0.212 ms | 5.215 ms | 3.092 ms |
| Configuration | 27 | 100.0% | 0.12 MB | 6.3 MB/s | 0.171 ms | 0.346 ms | 3.320 ms | 2.584 ms |
| Crescendo | 37 | 100.0% | 0.20 MB | 5.0 MB/s | 0.294 ms | 0.259 ms | 6.220 ms | 3.701 ms |
| dbatools | 1,792 | 100.0% | 16.95 MB | 29.0 MB/s | 0.080 ms | 0.200 ms | 3.429 ms | 1.684 ms |
| EZOut | 69 | 100.0%* | 0.48 MB | 6.3 MB/s | 0.351 ms | 0.339 ms | 6.740 ms | 4.499 ms |
| fleschutz-PowerShell | 688 | 100.0%* | 1.18 MB | 8.3 MB/s | 0.097 ms | 0.101 ms | 2.031 ms | 1.081 ms |
| GPOZaurr | 265 | 100.0% | 1.22 MB | 12.7 MB/s | 0.184 ms | 0.201 ms | 2.829 ms | 1.423 ms |
| GraphicalTools | 5 | 100.0% | 0.01 MB | 1.8 MB/s | 1.065 ms | 0.231 ms | 0.836 ms | 0.512 ms |
| ImportExcel | 257 | 100.0% | 0.75 MB | 9.2 MB/s | 0.141 ms | 0.274 ms | 2.937 ms | 0.992 ms |
| Invoke-Build | 177 | 100.0% | 0.36 MB | 6.5 MB/s | 0.173 ms | 0.210 ms | 3.600 ms | 2.429 ms |
| ModuleBuilder | 91 | 100.0% | 0.34 MB | 8.0 MB/s | 0.643 ms | 0.233 ms | 3.132 ms | 1.920 ms |
| MSAL.PS | 38 | 100.0% | 0.28 MB | 6.2 MB/s | 0.371 ms | 1.498 ms | 6.995 ms | 4.186 ms |
| NetworkingDsc | 233 | 100.0%* | 1.48 MB | 16.3 MB/s | 0.261 ms | 0.161 ms | 3.174 ms | 2.036 ms |
| Pansies | 19 | 100.0% | 0.02 MB | 1.7 MB/s | 0.086 ms | 0.467 ms | 1.512 ms | 0.563 ms |
| Pester | 273 | 100.0% | 2.79 MB | 16.5 MB/s | 0.211 ms | 0.164 ms | 6.171 ms | 5.279 ms |
| PipeScript | 638 | 100.0%* | 1.75 MB | 13.4 MB/s | 0.102 ms | 0.079 ms | 2.231 ms | 1.434 ms |
| Plaster | 103 | 100.0%* | 0.37 MB | 7.6 MB/s | 0.491 ms | 0.376 ms | 2.313 ms | 1.978 ms |
| platyPS | 33 | 100.0% | 0.20 MB | 7.3 MB/s | 0.812 ms | 0.998 ms | 2.775 ms | 1.500 ms |
| Pode | 276 | 100.0% | 4.02 MB | 20.5 MB/s | 0.196 ms | 0.180 ms | 6.412 ms | 3.744 ms |
| posh-git | 34 | 100.0% | 0.27 MB | 7.1 MB/s | 0.688 ms | 0.281 ms | 3.814 ms | 1.966 ms |
| PowerShell | 558 | 100.0%* | 5.89 MB | 14.1 MB/s | 0.247 ms | 0.185 ms | 6.020 ms | 3.886 ms |
| PowerShellGet | 31 | 100.0% | 0.32 MB | 9.1 MB/s | 0.969 ms | 0.221 ms | 5.747 ms | 1.375 ms |
| psake | 201 | 100.0% | 0.29 MB | 6.9 MB/s | 0.218 ms | 0.252 ms | 1.418 ms | 2.015 ms |
| PSAppDeployToolkit | 556 | 100.0% | 4.76 MB | 21.6 MB/s | 0.197 ms | 0.130 ms | 4.562 ms | 1.574 ms |
| PSDeploy | 129 | 100.0% | 0.47 MB | 12.5 MB/s | 0.606 ms | 1.271 ms | 1.395 ms | 0.793 ms |
| psframework | 354 | 100.0% | 1.25 MB | 12.6 MB/s | 0.176 ms | 0.214 ms | 2.603 ms | 1.757 ms |
| PSHTML | 268 | 100.0%* | 0.82 MB | 8.6 MB/s | 0.187 ms | 0.192 ms | 2.280 ms | 2.289 ms |
| PSReadLine | 10 | 100.0% | 0.08 MB | 5.4 MB/s | 0.134 ms | 0.357 ms | 2.707 ms | 1.750 ms |
| PSResourceGet | 79 | 100.0% | 0.84 MB | 10.7 MB/s | 0.297 ms | 0.203 ms | 5.122 ms | 3.381 ms |
| PSScriptAnalyzer | 271 | 100.0%* | 0.99 MB | 11.0 MB/s | 0.294 ms | 0.215 ms | 3.609 ms | 1.940 ms |
| PSScriptTools | 90 | 100.0%* | 0.45 MB | 5.4 MB/s | 0.644 ms | 0.395 ms | 4.932 ms | 2.503 ms |
| PSSharedGoods | 372 | 100.0% | 1.53 MB | 14.9 MB/s | 0.161 ms | 0.253 ms | 2.392 ms | 1.702 ms |
| PSSQLite | 12 | 100.0% | 0.06 MB | 3.9 MB/s | 0.276 ms | 0.569 ms | 2.909 ms | 0.808 ms |
| PSWriteHTML | 607 | 100.0% | 2.40 MB | 16.6 MB/s | 0.088 ms | 0.268 ms | 2.088 ms | 0.897 ms |
| Sampler | 182 | 100.0% | 1.28 MB | 9.6 MB/s | 0.249 ms | 0.193 ms | 7.206 ms | 4.656 ms |
| Scoop | 68 | 100.0% | 0.42 MB | 7.2 MB/s | 0.345 ms | 0.195 ms | 6.821 ms | 3.623 ms |
| SecretManagement | 15 | 100.0% | 0.06 MB | 5.4 MB/s | 0.372 ms | 0.263 ms | 2.127 ms | 2.105 ms |
| SecretStore | 7 | 100.0% | 0.04 MB | 3.4 MB/s | 1.234 ms | 0.241 ms | 3.701 ms | 2.680 ms |
| SqlServerDsc | 922 | 100.0% | 10.24 MB | 25.6 MB/s | 0.131 ms | 0.093 ms | 4.213 ms | 2.207 ms |
| StorageDsc | 83 | 100.0% | 0.92 MB | 9.1 MB/s | 0.791 ms | 0.283 ms | 7.262 ms | 5.432 ms |
| Testimo | 156 | 100.0% | 0.66 MB | 9.9 MB/s | 0.635 ms | 0.221 ms | 3.094 ms | 1.281 ms |
| ThreadJob | 9 | 100.0% | 0.04 MB | 3.0 MB/s | 1.087 ms | 0.436 ms | 3.300 ms | 2.912 ms |
| ugit | 158 | 100.0% | 0.28 MB | 5.8 MB/s | 0.157 ms | 0.380 ms | 2.402 ms | 2.950 ms |
| WebAdministrationDsc | 119 | 100.0% | 1.12 MB | 13.9 MB/s | 0.561 ms | 0.220 ms | 4.826 ms | 3.970 ms |
| winutil | 197 | 100.0% | 1.30 MB | 12.8 MB/s | 0.230 ms | 0.106 ms | 2.903 ms | 2.637 ms |

\*22 files excluded from clean-parse denominator are verified non-PowerShell template/transpiler syntax (`Plaster`: 3, `PipeScript`: 9, `EZOut`: 1), intentional negative parser test fixtures (`PowerShell`: 2, `PSScriptAnalyzer`: 2), or genuine upstream syntax typos (`choco`: 1, `NetworkingDsc`: 1, `PSHTML`: 1, `PSScriptTools`: 1, `fleschutz-PowerShell`: 1).
