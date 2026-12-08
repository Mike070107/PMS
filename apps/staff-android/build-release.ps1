$ErrorActionPreference = 'Stop'
$vault = Join-Path $env:LOCALAPPDATA 'PMS/employee-app-signing'
$originalStore = $env:PMS_STAFF_KEYSTORE
$originalPassword = $env:PMS_STAFF_KEY_PASSWORD
Push-Location $PSScriptRoot
try {
    if (!$env:PMS_STAFF_KEYSTORE) {
        $credential = Import-Clixml -LiteralPath (Join-Path $vault 'signing.credential.xml')
        $env:PMS_STAFF_KEYSTORE = (Resolve-Path (Join-Path $vault 'pms-staff.p12')).Path
        $env:PMS_STAFF_KEY_PASSWORD = $credential.GetNetworkCredential().Password
    }
    if (!$env:PMS_STAFF_KEY_PASSWORD) { throw '缺少员工 App 发布签名凭据' }
    & gradle assembleRelease --console=plain
    if ($LASTEXITCODE) { throw 'Android 构建失败' }
    $apk = (Resolve-Path 'build/outputs/apk/release/PmsStaff-release.apk').Path
    & python ../../deploy/publish-staff-android.py --check-only $apk
    if ($LASTEXITCODE) { throw '签名制品校验失败' }
    Write-Output $apk
} finally {
    Pop-Location
    $env:PMS_STAFF_KEYSTORE = $originalStore
    $env:PMS_STAFF_KEY_PASSWORD = $originalPassword
}
