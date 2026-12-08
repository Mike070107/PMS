"""Publish one signed employee APK. Usage: python deploy/publish-staff-android.py release.apk"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import shutil
import tempfile
import urllib.request
import uuid

SOURCE = "https://prsznh.cn/downloads/pms-staff-android/"
PACKAGE = "cn.prsznh.pms.staff"
HOST = "ubuntu@124.223.179.214"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("--check-only", action="store_true")
    args = parser.parse_args()
    # aapt on Windows cannot open a localized APK basename. Freeze exactly the
    # bytes that are inspected, hashed and eventually uploaded.
    with tempfile.TemporaryDirectory(prefix="pms-staff-release-") as staging:
        apk = Path(staging) / "candidate.apk"
        shutil.copyfile(args.apk.resolve(strict=True), apk)
        publish(apk, args.check_only)

def publish(apk, check_only):
    sdk = Path(os.environ["ANDROID_HOME"]) / "build-tools"
    build = max((d for d in sdk.iterdir() if re.fullmatch(r"[0-9.]+", d.name)), key=lambda d:tuple(map(int,d.name.split("."))))
    suffix = ".exe" if os.name == "nt" else ""
    badging = subprocess.check_output([str(build / ("aapt" + suffix)), "dump", "badging", apk.name], cwd=apk.parent, encoding="utf-8")
    found = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'", badging)
    if not found or found[1] != PACKAGE or "application-debuggable" in badging:
        sys.exit("Requires a release build of " + PACKAGE)
    if "uses-permission: name='android.permission.ACCESS_NETWORK_STATE'" not in badging:
        sys.exit("Missing ACCESS_NETWORK_STATE required by the startup network job on Android 14+")
    signer = build / ("apksigner.bat" if os.name == "nt" else "apksigner")
    verified = subprocess.check_output([str(signer),"verify","--print-certs",apk.name], cwd=apk.parent, encoding="utf-8")
    cert = re.search(r"certificate SHA-256 digest: ([a-f0-9]{64})",verified)
    if not cert or "CN=Android Debug" in verified:
        sys.exit("A verified release signing identity is required")
    code = int(found[2])
    manifest = dict(schema=1,packageName=PACKAGE,versionCode=code,versionName=found[3],
                    sha256=hashlib.sha256(apk.read_bytes()).hexdigest(),bytes=apk.stat().st_size,
                    file=f"staff-{code}.apk",certificateSha256=cert[1])
    print(json.dumps(manifest,ensure_ascii=False))
    if check_only:
        return
    opts = ["-o","BatchMode=yes","-o","ConnectTimeout=12","-i",str(Path.home()/".ssh/pms_repair_key.pem")]
    stage = "/tmp/pms-staff-" + uuid.uuid4().hex + ".apk"
    subprocess.run(["scp",*opts,str(apk),HOST+":"+stage], check=True, timeout=300)
    remote = """
import os, sys, json, pathlib, fcntl, hashlib, base64, shutil, subprocess
from pathlib import Path
if '10.0.4.8' not in subprocess.check_output(['hostname','-I']).decode().split(): raise ValueError('wrong target')
p=Path('/opt/pms-repair/downloads/pms-staff-android')
m=json.loads(base64.b64decode(sys.argv[2]))
candidate=Path(sys.argv[1])
try:
 with (p/'.publish-lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX)
  previous=json.loads((p/'latest.json').read_text())
  if previous==m: sys.exit(0)
  if m['versionCode']<=previous['versionCode'] or (previous.get('certificateSha256') and previous['certificateSha256']!=m['certificateSha256']): raise ValueError('version/signature conflict')
  if candidate.stat().st_size!=m['bytes'] or hashlib.sha256(candidate.read_bytes()).hexdigest()!=m['sha256']: raise ValueError('upload mismatch')
  dest=p/m['file']
  if dest.exists() and hashlib.sha256(dest.read_bytes()).hexdigest()!=m['sha256']: raise ValueError('immutable artifact conflict')
  tmp=p/(m['file']+'.part')
  shutil.copyfile(candidate,tmp);os.chmod(tmp,0o644);os.replace(tmp,dest)
  tmp=p/'latest.json.part';tmp.write_text(json.dumps(m));os.chmod(tmp,0o644);os.replace(tmp,p/'latest.json')
finally:
 candidate.unlink(missing_ok=True)
"""
    encoded = base64.b64encode(json.dumps(manifest).encode()).decode()
    subprocess.run(["ssh",*opts,HOST,"sudo -n python3 - "+stage+" "+encoded],input=remote.encode(),check=True,timeout=90)
    with urllib.request.urlopen(SOURCE+"latest.json",timeout=15) as resp:
        if json.load(resp)!=manifest: raise RuntimeError("Public manifest mismatch")
    with urllib.request.urlopen(SOURCE+manifest["file"],timeout=60) as resp:
        if hashlib.sha256(resp.read()).hexdigest()!=manifest["sha256"]: raise RuntimeError("Public APK mismatch")
    print("Verified",SOURCE+manifest["file"])
if __name__=="__main__":
    main()
