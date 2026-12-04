param(
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]+$')][string] $RunId,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string] $SourceCommit
)
$ErrorActionPreference = 'Stop'
$repo = 'Mike070107/PMS'
$info = & gh api "repos/$repo/actions/runs/$RunId"
if ($LASTEXITCODE -ne 0) { throw '无法回读 GitHub 验证任务' }
$run = $info | ConvertFrom-Json
if ($run.repository.full_name -ne $repo -or $run.head_repository.full_name -ne $repo -or
    $run.path -ne '.github/workflows/verify-windows-assistant.yml' -or
    $run.event -ne 'workflow_dispatch' -or $run.head_branch -ne 'main' -or $run.head_sha -ne $SourceCommit -or
    $run.status -ne 'completed' -or $run.conclusion -ne 'success') {
    throw 'Windows 验证任务与待发布主线提交不匹配或未成功'
}
$artifactName = "assistant-$SourceCommit-$($run.run_attempt)"
$evidence = Join-Path $PSScriptRoot ("../../artifacts/release-checks/assistant-installation-$RunId-" + [guid]::NewGuid().ToString('N'))
& gh run download $RunId --repo $repo --name $artifactName --dir $evidence
if ($LASTEXITCODE -ne 0) { throw '下载 Windows 验证制品失败' }
$binary = Join-Path $evidence 'Pms.DataSyncAssistant.V2.exe'
$proof = Get-Content -LiteralPath (Join-Path $evidence 'assistant-scm-test.json') -Raw | ConvertFrom-Json
$report = Get-Content -LiteralPath (Join-Path $evidence 'assistant-scm-test.txt') -Raw
$assembly = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'Properties/AssemblyInfo.cs') -Raw
if ($assembly -notmatch 'AssemblyVersion\("(\d+\.\d+\.\d+\.\d+)"\)') { throw '主线版本号无效' }
$version = $Matches[1]
if ($proof.version -ne $version -or [Diagnostics.FileVersionInfo]::GetVersionInfo($binary).FileVersion -ne $version -or
    $proof.sha256 -ne (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash -or
    $report -notmatch '^PASS real Windows SCM:' -or !(Test-Path -LiteralPath (Join-Path $evidence 'assistant-self-test.txt') -PathType Leaf)) {
    throw '安装包版本、哈希或测试回执不匹配'
}
Write-Host "Windows 安装和回退验证通过 $($run.html_url) / SHA-256 $($proof.sha256)"
(Resolve-Path -LiteralPath $binary).Path
